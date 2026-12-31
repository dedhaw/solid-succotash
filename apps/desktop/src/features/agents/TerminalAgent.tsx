/**
 * An agent tab for a provider that cannot run as a chat (Codex, Gemini,
 * opencode, …): the terminal session the tab is bound to (AgentView.tsx binds
 * it, as it binds a chat), or a button to start one. There is no text bar: the
 * provider's own prompt is in the terminal.
 */
import { useState } from "react";
import { useShell } from "../../app/store";
import { LoaderMark } from "../../app/ui/Loader";
import { TerminalEmbed } from "../terminal/TerminalEmbed";
import { useAgentData } from "./agentData";
import { startLogin, startSession } from "./api";
import { EffortPick } from "./EffortPick";
import { effortLevels } from "./effort";
import { beginStart } from "./starting";
import type { Provider, Session } from "./types";

function message(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "Something went wrong.";
}

export interface TerminalAgentProps {
  /** The tab it is in: no other tab takes the agent this one starts. */
  tabId: string;
  provider: Provider;
  /** The model to start it with. Null: the provider's own default. */
  model?: string | null;
  worktree: string | null;
  /**
   * The workspace has no worktree yet: `worktree` is then the main one. A chat
   * is asked to make itself a worktree; a program in a terminal cannot be, and
   * would work in the main worktree. So it cannot be started here.
   */
  draft?: boolean;
  /** The running session the tab is bound to, if any: one session shows in one tab. */
  session?: Session | undefined;
  /** The tab started a session: it is that tab's. */
  onStarted?: (session: Session) => void;
  /** The tab is on screen. */
  visible: boolean;
  /** On screen, in the pane the keyboard acts on. */
  focused: boolean;
}

export function TerminalAgent({
  tabId,
  provider,
  model,
  worktree,
  draft = false,
  session,
  onStarted,
  visible,
  focused,
}: TerminalAgentProps) {
  const sessions = useAgentData((state) => state.sessions);
  const loadSessions = useAgentData((state) => state.loadSessions);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const models = useAgentData((state) => state.models);
  const levels = effortLevels(models, provider.id, model ?? null);
  const [picked, setPicked] = useState<string | null>(null);
  // Another model may not have the level that was picked.
  const effort = picked !== null && levels.includes(picked) ? picked : null;

  if (session) {
    return (
      <div className="ag-term">
        <TerminalEmbed
          key={session.terminal_id}
          id={session.terminal_id}
          title={session.title}
          active={focused}
          visible={visible}
        />
      </div>
    );
  }

  const start = async () => {
    if (!worktree || draft || busy) return;
    setBusy(true);
    setError(null);
    const settled = beginStart(tabId, { provider: provider.id, worktree }, sessions ?? []);
    try {
      const started = await startSession({
        provider: provider.id,
        worktree,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
      });
      await loadSessions();
      onStarted?.(started);
    } catch (cause) {
      setError(message(cause));
    } finally {
      settled();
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
            disabled={!worktree || draft || busy || sessions === null}
            onClick={start}
          >
            {busy || sessions === null ? <LoaderMark /> : null}
            Start {provider.name}
          </button>
          <EffortPick levels={levels} current={effort} onPick={setPicked} />
          {provider.can_login && provider.auth === "signed_out" ? (
            <button type="button" className="ws-btn ws-btn-lg" onClick={signIn}>
              Sign in
            </button>
          ) : null}
        </div>
      ) : (
        <p className="ag-term-note">{provider.name} is not installed</p>
      )}
      {provider.installed && draft ? (
        <p className="ag-term-note">
          {provider.name} needs a worktree to run in. Name this workspace to make one.
        </p>
      ) : null}
      {error ? (
        <p className="ag-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
