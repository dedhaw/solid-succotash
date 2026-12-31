/**
 * An agent tab for a provider that cannot run as a chat (Codex, Gemini,
 * opencode, …): its terminal session in this worktree, or a button to start
 * one. There is no text bar: the provider's own prompt is in the terminal.
 */
import { lazy, Suspense, useState } from "react";
import { useShell } from "../../app/store";
import { useAgentData } from "./agentData";
import { startLogin, startSession } from "./api";
import type { Provider, Session } from "./types";
import "../terminal/terminal.css";

// xterm.js is large: loaded when a terminal is first shown.
const TerminalView = lazy(() =>
  import("../terminal/TerminalView").then((module) => ({ default: module.TerminalView })),
);

function message(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "Something went wrong.";
}

/** The provider's running session in the worktree, newest first. */
export function runningSession(
  sessions: Session[] | null,
  providerId: string,
  worktree: string | null,
): Session | undefined {
  return (sessions ?? [])
    .filter(
      (session) =>
        session.status === "running" &&
        session.provider === providerId &&
        session.worktree === worktree,
    )
    .sort((a, b) => b.started_at_ms - a.started_at_ms)[0];
}

export interface TerminalAgentProps {
  provider: Provider;
  worktree: string | null;
  /** The tab is on screen. */
  visible: boolean;
}

export function TerminalAgent({ provider, worktree, visible }: TerminalAgentProps) {
  const sessions = useAgentData((state) => state.sessions);
  const loadSessions = useAgentData((state) => state.loadSessions);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const session = runningSession(sessions, provider.id, worktree);

  if (session) {
    return (
      <div className="ag-term">
        <Suspense fallback={null}>
          <TerminalView id={session.terminal_id} title={session.title} active={visible} />
        </Suspense>
      </div>
    );
  }

  const start = async () => {
    if (!worktree || busy) return;
    setBusy(true);
    setError(null);
    try {
      await startSession({ provider: provider.id, worktree });
      await loadSessions();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  };

  const signIn = async () => {
    setError(null);
    try {
      const { terminal_id } = await startLogin(provider.id);
      // The provider's own sign-in runs in a terminal: show it.
      useShell.getState().setActiveMain("terminal");
      window.dispatchEvent(
        new CustomEvent("workspace:focus-terminal", { detail: { id: terminal_id } }),
      );
    } catch (cause) {
      setError(message(cause));
    }
  };

  return (
    <div className="ag-term ag-term-empty">
      {provider.installed ? (
        <div className="ag-term-actions">
          <button
            type="button"
            className="ws-btn ws-btn-lg ws-btn-primary"
            disabled={!worktree || busy || sessions === null}
            onClick={start}
          >
            Start {provider.name}
          </button>
          {provider.can_login && provider.auth === "signed_out" ? (
            <button type="button" className="ws-btn ws-btn-lg" onClick={signIn}>
              Sign in
            </button>
          ) : null}
        </div>
      ) : (
        <p className="ag-term-note">{provider.name} is not installed</p>
      )}
      {error ? (
        <p className="ag-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
