import { Plus, RefreshCw, Square, X } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { type Command, useCommands } from "../../app/commands";
import { useShell } from "../../app/store";
import {
  baseName,
  homeOf,
  samePath,
  trimSlash,
  useSelectedWorkspace,
} from "../../app/workspace/store";
import { DaemonError } from "../../lib/daemon";
import { subscribe } from "../../lib/events";
import { revealSidebar } from "../mobile/drawer";
import { AgentLogo } from "./AgentLogo";
import {
  fetchProviders,
  fetchSessions,
  fetchTerminalIds,
  forgetSession,
  startLogin,
  startSession,
  stopTerminal,
} from "./api";
import type { Provider, Session } from "./types";
import "./agents.css";
import { Loader, LoaderMark } from "../../app/ui/Loader";

/** Shows a terminal in the main area. The terminal feature listens for the event. */
function focusTerminal(id: string) {
  const shell = useShell.getState();
  // The panels are behind the welcome screen while no worktree is selected.
  shell.dismissWelcome();
  shell.setActiveMain("terminal");
  window.dispatchEvent(new CustomEvent("workspace:focus-terminal", { detail: { id } }));
}

function message(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "Something went wrong.";
}

function stateLabel(session: Session): string {
  if (session.status === "running") return "Running";
  if (session.status === "finished") return "Finished";
  return session.exit_code === null ? "Stopped" : `Failed (exit ${session.exit_code})`;
}

function providerState(provider: Provider): string {
  if (!provider.installed) return "Not installed";
  if (provider.auth === "signed_in") return "Signed in";
  if (provider.auth === "signed_out") return "Signed out";
  return "Installed, sign-in unknown";
}

/**
 * Sessions grouped by the worktree that is their home (one group however the
 * path is written), the active worktree first, newest session first.
 */
function groupByWorktree(sessions: Session[], active: string | null) {
  const groups = new Map<string, Session[]>();
  for (const session of [...sessions].sort((a, b) => b.started_at_ms - a.started_at_ms)) {
    const home = trimSlash(homeOf(session));
    const group = groups.get(home);
    if (group) group.push(session);
    else groups.set(home, [session]);
  }
  const first = (path: string) => Number(active !== null && samePath(path, active));
  return [...groups.entries()].sort(([a], [b]) => first(b) - first(a));
}

interface NewAgentProps {
  /** Null until the daemon has answered once. */
  providers: Provider[] | null;
  /** Why the last check of the providers failed, if it did. */
  providersError: string | null;
  onRetryProviders: () => void;
  worktree: string | null;
  onStarted: (session: Session) => void;
}

function NewAgent({
  providers,
  providersError,
  onRetryProviders,
  worktree,
  onStarted,
}: NewAgentProps) {
  /** The selected workspace has no worktree yet: `worktree` is the main one it stands on. */
  const draft = useSelectedWorkspace()?.draft !== undefined;
  const [open, setOpen] = useState(false);
  const [providerId, setProviderId] = useState("");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const formId = useId();
  const promptInput = useRef<HTMLTextAreaElement>(null);
  /** Bumped by the command, which opens the form to type in it. */
  const [focusAsked, setFocusAsked] = useState(0);

  useEffect(() => {
    if (focusAsked > 0) promptInput.current?.focus();
  }, [focusAsked]);

  const installed = (providers ?? []).filter((provider) => provider.installed);
  // Prefer a provider the user is signed in to; keep an explicit choice.
  const chosen =
    installed.find((provider) => provider.id === providerId) ??
    installed.find((provider) => provider.auth === "signed_in") ??
    installed[0];

  // Why an agent cannot be started right now. The button is disabled with the
  // reason beside it, so it never opens a form that cannot be submitted.
  let blocked: string | null = null;
  let retry = false;
  if (!worktree) blocked = "Select a worktree to start an agent in it.";
  else if (providers === null && providersError !== null) {
    blocked = `Couldn't check which agents are installed: ${providersError}`;
    retry = true;
  }
  // The daemon runs every CLI's version and status command; that takes a while.
  else if (providers === null) blocked = "Checking installed agents…";
  else if (installed.length === 0) blocked = "No agent CLI is installed on this machine yet.";

  useCommands([
    {
      id: "agents.new",
      title: "New agent",
      group: "Agents",
      shortcut: "Mod+Shift+A",
      over: ["settings"],
      keywords: ["start", "run", "claude", "codex", "agy", "antigravity"],
      // The button's own rule.
      enabled: blocked === null,
      run: () => {
        revealSidebar();
        setOpen(true);
        setFocusAsked((count) => count + 1);
      },
    },
  ]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!worktree || !chosen || busy) return;
    setBusy(true);
    setError(null);
    try {
      const text = prompt.trim();
      const session = await startSession({
        provider: chosen.id,
        worktree,
        ...(text ? { prompt: text } : {}),
      });
      setPrompt("");
      setOpen(false);
      onStarted(session);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="agents-new">
      <button
        type="button"
        className="agents-button"
        aria-expanded={open && !blocked}
        aria-controls={formId}
        disabled={blocked !== null}
        onClick={() => setOpen((value) => !value)}
      >
        <Plus size={14} aria-hidden="true" />
        New agent
      </button>
      {blocked ? (
        <p className="agents-hint">
          {providers === null && !retry && worktree ? (
            <Loader size="inline" label={blocked} />
          ) : (
            blocked
          )}
          {retry ? (
            <>
              {" "}
              <button type="button" className="agents-link" onClick={onRetryProviders}>
                Try again
              </button>
            </>
          ) : null}
        </p>
      ) : null}
      {open && !blocked && worktree ? (
        <form id={formId} className="agents-form" onSubmit={submit}>
          <label>
            <span>Agent</span>
            <select
              value={chosen?.id ?? ""}
              onChange={(event) => setProviderId(event.target.value)}
            >
              {installed.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {provider.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>Prompt (optional)</span>
            <textarea
              rows={3}
              value={prompt}
              placeholder="What should it do?"
              ref={promptInput}
              onChange={(event) => setPrompt(event.target.value)}
            />
          </label>
          <p className="agents-hint" title={worktree}>
            Runs in {baseName(worktree)}
            {/* A workspace with no worktree yet stands on the main one: say where this goes. */}
            {draft ? ", the main worktree: this workspace has no worktree yet" : null}
          </p>
          {error ? (
            <p className="agents-error" role="alert">
              {error}
            </p>
          ) : null}
          <button type="submit" className="agents-button agents-button-primary" disabled={busy}>
            {busy ? <LoaderMark /> : null}
            {busy ? "Starting…" : "Start agent"}
          </button>
        </form>
      ) : null}
    </div>
  );
}

export function AgentsPanel() {
  const activeWorktree = useShell((state) => state.activeWorktree);
  const online = useShell((state) => state.daemonStatus === "online");
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [providers, setProviders] = useState<Provider[] | null>(null);
  /** Terminals that still exist. Null when that is not known. */
  const [terminals, setTerminals] = useState<Set<string> | null>(null);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState<string | null>(null);
  /** Terminals running a sign-in; when one exits, sign-in state is re-read. */
  const loginTerminals = useRef(new Set<string>());
  const loaded = useRef(false);
  const mounted = useRef(true);

  /** Resolves with the ids of the terminals that exist, or null if unknown. */
  const loadTerminals = useCallback(async (): Promise<Set<string> | null> => {
    // Not knowing is fine: every session then keeps its link.
    const next = await fetchTerminalIds().catch(() => null);
    if (mounted.current) setTerminals(next);
    return next;
  }, []);

  /**
   * Reads the sessions, then which terminals exist. In that order, so a
   * session that has just started is never listed without its terminal.
   * Resolves with the sessions, or null when they could not be loaded.
   */
  const loadSessions = useCallback(async (): Promise<Session[] | null> => {
    try {
      const next = await fetchSessions();
      const existing = await fetchTerminalIds().catch(() => null);
      if (!mounted.current) return null;
      setSessions(next);
      setTerminals(existing);
      setSessionsError(null);
      return next;
    } catch (cause) {
      if (mounted.current) setSessionsError(message(cause));
      return null;
    }
  }, []);

  const loadProviders = useCallback(async () => {
    // Back to "checking" while a retry is under way.
    setProvidersError(null);
    try {
      const next = await fetchProviders();
      if (!mounted.current) return;
      setProviders(next);
    } catch (cause) {
      if (mounted.current) setProvidersError(message(cause));
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Load on mount, and again each time the daemon comes (back) online.
  useEffect(() => {
    if (loaded.current && !online) return;
    loaded.current = true;
    loadSessions();
    loadProviders();
  }, [online, loadSessions, loadProviders]);

  useEffect(() => subscribe(() => loadSessions(), "agents"), [loadSessions]);

  // The event stream (re)connected. Whatever happened while it was down, a
  // daemon restart included, was never announced here: read everything again.
  useEffect(
    () =>
      subscribe((event) => {
        if (event.kind !== "open" && event.kind !== "lagged") return;
        loadSessions();
        loadProviders();
      }, "connection"),
    [loadSessions, loadProviders],
  );

  useEffect(
    () =>
      subscribe((event) => {
        loadTerminals();
        const id = (event.payload as { id?: unknown } | null)?.id;
        if (event.kind === "exited" && typeof id === "string" && loginTerminals.current.delete(id))
          loadProviders();
      }, "terminal"),
    [loadProviders, loadTerminals],
  );

  async function signIn(provider: Provider) {
    setSigningIn(provider.id);
    setActionError(null);
    try {
      const { terminal_id } = await startLogin(provider.id);
      loginTerminals.current.add(terminal_id);
      focusTerminal(terminal_id);
    } catch (cause) {
      setActionError(`Couldn't start sign-in for ${provider.name}: ${message(cause)}`);
    } finally {
      setSigningIn(null);
    }
  }

  async function stop(session: Session) {
    setActionError(null);
    const failed = "Couldn't stop that agent from here. Close its terminal instead.";
    try {
      await stopTerminal(session.terminal_id);
    } catch (cause) {
      if (!(cause instanceof DaemonError && cause.status === 404)) {
        setActionError(failed);
        return;
      }
      // No such terminal: the agent is already gone and this list is out of
      // date (events were missed, or the daemon restarted). Read it again
      // instead of reporting an error about something that is over.
      const current = await loadSessions();
      const still = current?.find((item) => item.id === session.id);
      // Unless the daemon really does still call it running (an older daemon
      // without the stop route answers 404 too).
      if (still?.status === "running" && mounted.current) setActionError(failed);
    }
  }

  /**
   * Shows a session's terminal, after checking that it is still there: closing
   * an ended terminal's tab is not announced, so the list may not know yet.
   */
  async function show(session: Session) {
    const existing = await loadTerminals();
    if (existing === null || existing.has(session.terminal_id)) focusTerminal(session.terminal_id);
  }

  async function dismiss(session: Session) {
    setActionError(null);
    try {
      await forgetSession(session.id);
    } catch (cause) {
      setActionError(message(cause));
    }
    loadSessions();
  }

  const providerName = (id: string) =>
    providers?.find((provider) => provider.id === id)?.name ?? id;
  const groups = groupByWorktree(sessions ?? [], activeWorktree);

  const commands: Command[] = [
    {
      id: "agents.checkProviders",
      title: "Check providers again",
      group: "Agents",
      keywords: ["refresh", "installed", "sign in"],
      run: () => {
        loadProviders();
      },
    },
    ...(providers ?? [])
      // The rule that shows a provider's "Sign in" button.
      .filter(
        (provider) => provider.installed && provider.can_login && provider.auth !== "signed_in",
      )
      .map(
        (provider): Command => ({
          id: `agents.signIn.${provider.id}`,
          title: `Sign in to ${provider.name}`,
          group: "Agents",
          keywords: ["login", "log in"],
          enabled: signingIn !== provider.id,
          run: () => signIn(provider),
        }),
      ),
    ...groups.flatMap(([, items]) =>
      items.flatMap((session): Command[] => [
        {
          id: `agents.show.${session.id}`,
          title: `Show agent's terminal: ${session.title}`,
          group: "Agents",
          keywords: [providerName(session.provider), baseName(homeOf(session))],
          run: () => focusTerminal(session.terminal_id),
        },
        session.status === "running"
          ? {
              id: `agents.stop.${session.id}`,
              title: `Stop agent: ${session.title}`,
              group: "Agents",
              keywords: ["kill", "cancel", providerName(session.provider)],
              run: () => stop(session),
            }
          : {
              id: `agents.dismiss.${session.id}`,
              title: `Remove agent from the list: ${session.title}`,
              group: "Agents",
              keywords: ["dismiss", "forget", "clear"],
              run: () => dismiss(session),
            },
      ]),
    ),
  ];
  useCommands(commands);

  return (
    <div className="agents">
      <NewAgent
        providers={providers}
        providersError={providersError}
        onRetryProviders={loadProviders}
        worktree={activeWorktree}
        onStarted={(session) => {
          loadSessions();
          focusTerminal(session.terminal_id);
        }}
      />

      {actionError ? (
        <p className="agents-error" role="alert">
          {actionError}
        </p>
      ) : null}

      {sessionsError ? (
        <div className="agents-error" role="alert">
          <span>Couldn't load agents: {sessionsError}</span>
          <button type="button" className="agents-link" onClick={loadSessions}>
            Try again
          </button>
        </div>
      ) : sessions === null ? (
        <p className="agents-hint">
          <Loader size="inline" label="Loading agents…" />
        </p>
      ) : sessions.length === 0 ? (
        <p className="agents-hint">No agents yet. Start one to see it here.</p>
      ) : (
        groups.map(([worktree, items]) => (
          <section key={worktree} className="agents-group" aria-label={`Agents in ${worktree}`}>
            <h3 title={worktree}>{baseName(worktree)}</h3>
            <ul>
              {items.map((session) => {
                const name = providerName(session.provider);
                const state = stateLabel(session);
                // The user closed this agent's terminal tab: nothing to show.
                const closed = terminals !== null && !terminals.has(session.terminal_id);
                const summary = (
                  <>
                    <span className="agents-dot" aria-hidden="true" />
                    <AgentLogo name={name} />
                    <span className="agents-session-text">
                      <span className="agents-session-title">{session.title}</span>
                      <span className="agents-session-meta">
                        {name} · <span className="agents-state">{state}</span>
                        {closed ? " · Terminal closed" : null}
                      </span>
                    </span>
                  </>
                );
                return (
                  <li key={session.id} className={`agents-session agents-${session.status}`}>
                    {closed ? (
                      <div className="agents-session-main agents-session-closed">{summary}</div>
                    ) : (
                      <button
                        type="button"
                        className="agents-session-main"
                        title="Show this agent's terminal"
                        onClick={() => show(session)}
                      >
                        {summary}
                      </button>
                    )}
                    {session.status === "running" ? (
                      <button type="button" className="icon-button" onClick={() => stop(session)}>
                        <Square size={12} aria-hidden="true" />
                        <span className="sr-only">Stop {session.title}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="icon-button"
                        onClick={() => dismiss(session)}
                      >
                        <X size={14} aria-hidden="true" />
                        <span className="sr-only">Remove {session.title} from the list</span>
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        ))
      )}

      <section className="agents-providers" aria-label="Agent providers">
        <div className="agents-providers-head">
          <h3>Providers</h3>
          <button type="button" className="icon-button" onClick={loadProviders}>
            <RefreshCw size={12} aria-hidden="true" />
            <span className="sr-only">Check providers again</span>
          </button>
        </div>
        {providersError ? (
          <p className="agents-error" role="alert">
            Couldn't check providers: {providersError}
          </p>
        ) : providers === null ? (
          <p className="agents-hint">
            <Loader size="inline" label="Checking installed agents…" />
          </p>
        ) : providers.length === 0 ? (
          <p className="agents-hint">No providers are configured.</p>
        ) : (
          <ul>
            {providers.map((provider) => (
              <li
                key={provider.id}
                className={
                  provider.installed ? "agents-provider" : "agents-provider agents-missing"
                }
              >
                <AgentLogo name={provider.name} />
                <span className="agents-provider-text" title={provider.version ?? undefined}>
                  <span className="agents-provider-name">{provider.name}</span>
                  <span className="agents-provider-state">{providerState(provider)}</span>
                </span>
                {provider.installed && provider.can_login && provider.auth !== "signed_in" ? (
                  <button
                    type="button"
                    className="agents-button"
                    disabled={signingIn === provider.id}
                    aria-label={`Sign in to ${provider.name}`}
                    onClick={() => signIn(provider)}
                  >
                    Sign in
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
