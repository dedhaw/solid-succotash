/**
 * Settings: sign in to, and out of, each coding-agent CLI's own account.
 *
 * Every flow is the provider's own command (`claude auth login`, `codex
 * login`, ...) running in a daemon terminal that is shown here, under the
 * provider's row. Workspace never sees a credential.
 *
 * A provider that lists models also has them here, each with a tick: the
 * ticked ones are those the model menu shows.
 */
import { ChevronRight } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useShell } from "../../app/store";
import { type DaemonTarget, getDaemon, onDaemonChange } from "../../lib/daemon";
import { subscribe } from "../../lib/events";
import { isLoopbackUrl } from "../network/address";
import { hostLabel } from "../network/machines";
import { TerminalEmbed } from "../terminal/TerminalEmbed";
import { AgentLogo } from "./AgentLogo";
import { useAgentData } from "./agentData";
import {
  fetchModels,
  fetchProviders,
  removeTerminal,
  showModel,
  startLogin,
  startLogout,
} from "./api";
import type { Provider, ProviderModels } from "./types";
import "../terminal/terminal.css";
import "./accounts.css";
import { Loader, LoaderMark } from "../../app/ui/Loader";

type FlowKind = "login" | "logout";

/** The one sign-in or sign-out terminal shown in the panel. */
interface Flow {
  kind: FlowKind;
  providerId: string;
  providerName: string;
  terminalId: string;
  /** `undefined` while it runs; then the exit code, `null` if it was killed. */
  exit?: number | null;
}

function message(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "Something went wrong.";
}

function providerState(provider: Provider): string {
  if (!provider.installed) return "Not installed";
  if (provider.auth === "signed_in") return "Signed in";
  if (provider.auth === "signed_out") return "Signed out";
  return "Installed, sign-in unknown";
}

/** Offered while sign-in state is unknown too: the CLI itself knows better. */
function canSignIn(provider: Provider): boolean {
  return provider.installed && provider.can_login && provider.auth !== "signed_in";
}

/** `can_logout` is absent on a daemon without the sign-out route. */
function canSignOut(provider: Provider): boolean {
  return provider.installed && provider.can_logout === true && provider.auth !== "signed_out";
}

const noun = (kind: FlowKind) => (kind === "login" ? "sign-in" : "sign-out");
const Noun = (kind: FlowKind) => (kind === "login" ? "Sign-in" : "Sign-out");

function flowTitle(flow: Pick<Flow, "kind" | "providerName">): string {
  return flow.kind === "login"
    ? `Sign in to ${flow.providerName}`
    : `Sign out of ${flow.providerName}`;
}

function flowStatus(flow: Flow): string {
  if (flow.exit === undefined) {
    return flow.kind === "login"
      ? `Follow the steps below to sign in to ${flow.providerName}.`
      : `Signing out of ${flow.providerName}…`;
  }
  return flow.exit === null
    ? `${Noun(flow.kind)} for ${flow.providerName} ended before it finished.`
    : `${Noun(flow.kind)} for ${flow.providerName} did not finish (exit ${flow.exit}). The terminal below says why.`;
}

function useDaemonTarget(): DaemonTarget {
  const [target, setTarget] = useState(getDaemon);
  useEffect(() => {
    setTarget(getDaemon());
    return onDaemonChange(setTarget);
  }, []);
  return target;
}

export function AccountsPanel() {
  const online = useShell((state) => state.daemonStatus === "online");
  const target = useDaemonTarget();
  const [providers, setProviders] = useState<Provider[] | null>(null);
  /** The models of each usable provider. Empty until known, and on a daemon without them. */
  const [models, setModels] = useState<ProviderModels[]>([]);
  /** The provider whose models are on show. */
  const [listed, setListed] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  /** What the last flow that ended well did, said once. */
  const [done, setDone] = useState<string | null>(null);
  /** The provider whose flow is being started. */
  const [starting, setStarting] = useState<string | null>(null);
  const [flow, setFlowState] = useState<Flow | null>(null);
  /** The same flow, for the event handler: it must not wait for a render. */
  const flowRef = useRef<Flow | null>(null);
  /**
   * Terminals that ended while a flow was being started. A command that
   * fails at once can exit before the request that started it has answered.
   */
  const earlyExits = useRef<Map<string, number | null> | null>(null);
  const loaded = useRef(false);
  const mounted = useRef(true);

  const setFlow = useCallback((next: Flow | null) => {
    flowRef.current = next;
    if (mounted.current) setFlowState(next);
  }, []);

  const loadProviders = useCallback(async () => {
    setChecking(true);
    try {
      // The models are an extra: without them the panel is as it was.
      const [next, nextModels] = await Promise.all([
        fetchProviders(),
        fetchModels().catch(() => [] as ProviderModels[]),
      ]);
      if (!mounted.current) return;
      setProviders(next);
      setModels(nextModels);
      setError(null);
    } catch (cause) {
      if (mounted.current) setError(message(cause));
    } finally {
      if (mounted.current) setChecking(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      // A running flow is left alone: it can be finished in the Terminal tab.
      mounted.current = false;
    };
  }, []);

  // Load on mount, and again each time the daemon comes (back) online.
  useEffect(() => {
    if (loaded.current && !online) return;
    loaded.current = true;
    loadProviders();
  }, [online, loadProviders]);

  /** The flow's terminal ended: read sign-in state again, and tidy up if it went well. */
  const ended = useCallback(
    (current: Flow, exit: number | null) => {
      loadProviders();
      if (exit === 0) {
        setFlow(null);
        setDone(`${Noun(current.kind)} for ${current.providerName} finished.`);
        // So it does not linger in the Terminal tab. Nothing to do if it is gone.
        removeTerminal(current.terminalId).catch(() => {});
      } else {
        setFlow({ ...current, exit });
      }
    },
    [loadProviders, setFlow],
  );

  useEffect(
    () =>
      subscribe((event) => {
        if (event.kind !== "exited") return;
        const payload = event.payload as { id?: unknown; exit_code?: unknown } | null;
        if (typeof payload?.id !== "string") return;
        const exit = typeof payload.exit_code === "number" ? payload.exit_code : null;
        earlyExits.current?.set(payload.id, exit);
        const current = flowRef.current;
        if (current && current.terminalId === payload.id && current.exit === undefined)
          ended(current, exit);
      }, "terminal"),
    [ended],
  );

  async function start(provider: Provider, kind: FlowKind) {
    // One flow at a time. The buttons are disabled; this is for a double click.
    const shown = flowRef.current;
    if (earlyExits.current !== null || (shown && shown.exit === undefined)) return;
    const previous = shown;
    setStarting(provider.id);
    setActionError(null);
    setDone(null);
    earlyExits.current = new Map();
    try {
      const { terminal_id } = await (kind === "login" ? startLogin : startLogout)(provider.id);
      // A flow that ended badly gives way to the new one.
      if (previous) removeTerminal(previous.terminalId).catch(() => {});
      const next: Flow = {
        kind,
        providerId: provider.id,
        providerName: provider.name,
        terminalId: terminal_id,
      };
      setFlow(next);
      const early = earlyExits.current.get(terminal_id);
      if (early !== undefined) ended(next, early);
    } catch (cause) {
      if (mounted.current)
        setActionError(`Couldn't start ${noun(kind)} for ${provider.name}: ${message(cause)}`);
    } finally {
      earlyExits.current = null;
      if (mounted.current) setStarting(null);
    }
  }

  /** Puts a model in the model menu, or takes it out. */
  async function show(section: ProviderModels, modelId: string, shown: boolean) {
    const mark = (to: boolean) =>
      setModels((all) =>
        all.map((one) =>
          one.provider === section.provider
            ? {
                ...one,
                models: one.models.map((model) =>
                  model.id === modelId ? { ...model, shown: to } : model,
                ),
              }
            : one,
        ),
      );
    setActionError(null);
    mark(shown);
    try {
      await showModel(section.provider, modelId, shown);
      // The menus of the agent tabs read the list from here.
      void useAgentData.getState().loadModels();
    } catch (cause) {
      if (!mounted.current) return;
      mark(!shown);
      setActionError(`Couldn't change the models of ${section.name}: ${message(cause)}`);
    }
  }

  /** Cancel while it runs, Close once it has ended: both remove the terminal. */
  async function close(current: Flow) {
    setFlow(null);
    try {
      await removeTerminal(current.terminalId);
    } catch {
      // Already gone (closed in the Terminal tab, or the daemon restarted).
    }
    // A cancelled flow may still have changed something.
    if (mounted.current) loadProviders();
  }

  const running = flow !== null && flow.exit === undefined;
  const busy = starting !== null || running;
  const remote = !target.embedded && !isLoopbackUrl(target.url);

  return (
    <div className="accounts">
      <h2>Agent accounts</h2>
      <p className="accounts-lead">
        Each agent signs in with its own account or subscription, through its own CLI. Workspace
        starts that sign-in in a terminal and never sees your credentials.
      </p>
      {remote ? (
        <p className="accounts-note">
          Sign-in runs on the connected machine ({hostLabel(target.url)}), and signs in the agents
          there. If it opens a browser, it opens on that machine; most CLIs also print a link or a
          code you can use from here.
        </p>
      ) : null}

      <section className="accounts-section" aria-label="Agent accounts">
        <div className="accounts-section-head">
          <h3>Agents</h3>
          <button
            type="button"
            className="accounts-button accounts-button-quiet"
            disabled={checking}
            onClick={loadProviders}
          >
            {checking && providers !== null ? <LoaderMark /> : null}
            {checking && providers !== null ? "Checking…" : "Check again"}
          </button>
        </div>

        {actionError ? (
          <p className="accounts-error" role="alert">
            {actionError}
          </p>
        ) : null}
        {done ? (
          <p className="accounts-note" role="status">
            {done}
          </p>
        ) : null}

        {error ? (
          <div className="accounts-error" role="alert">
            <span>Couldn't check agents: {error}</span>
            <button type="button" className="accounts-button" onClick={loadProviders}>
              Try again
            </button>
          </div>
        ) : null}
        {providers === null ? (
          error ? null : (
            <p className="accounts-note">
              <Loader size="inline" label="Checking installed agents…" />
            </p>
          )
        ) : providers.length === 0 ? (
          <p className="accounts-note">No agents are configured on the connected machine.</p>
        ) : (
          <ul className="accounts-list">
            {providers.map((provider) => {
              const shown = flow?.providerId === provider.id ? flow : null;
              const section = models.find(
                (one) => one.provider === provider.id && one.models.length > 0,
              );
              const inMenu = section?.models.filter((model) => model.shown !== false).length;
              const open = listed === provider.id;
              return (
                <li
                  key={provider.id}
                  className={provider.installed ? "accounts-row" : "accounts-row accounts-missing"}
                >
                  <div className="accounts-row-main">
                    <span className="accounts-name">
                      <AgentLogo name={provider.name} />
                      {provider.name}
                    </span>
                    {provider.installed ? (
                      provider.version ? (
                        <span className="accounts-meta">{provider.version}</span>
                      ) : null
                    ) : (
                      <span className="accounts-note">
                        Install its CLI on the connected machine to use it.
                      </span>
                    )}
                  </div>
                  <div className="accounts-row-side">
                    <span
                      className={
                        provider.installed && provider.auth === "signed_in"
                          ? "accounts-badge accounts-badge-ok"
                          : "accounts-badge"
                      }
                    >
                      {providerState(provider)}
                    </span>
                    {canSignIn(provider) ? (
                      <button
                        type="button"
                        className="accounts-button accounts-button-primary"
                        disabled={busy}
                        aria-label={`Sign in to ${provider.name}`}
                        onClick={() => start(provider, "login")}
                      >
                        {starting === provider.id ? <LoaderMark /> : null}
                        {starting === provider.id ? "Starting…" : "Sign in"}
                      </button>
                    ) : null}
                    {canSignOut(provider) ? (
                      <button
                        type="button"
                        className="accounts-button"
                        disabled={busy}
                        aria-label={`Sign out of ${provider.name}`}
                        onClick={() => start(provider, "logout")}
                      >
                        {starting === provider.id ? <LoaderMark /> : null}
                        {starting === provider.id ? "Starting…" : "Sign out"}
                      </button>
                    ) : null}
                  </div>
                  {section ? (
                    <div className="accounts-models">
                      <button
                        type="button"
                        className="accounts-button accounts-button-quiet accounts-models-toggle"
                        aria-expanded={open}
                        aria-label={`Models of ${provider.name}`}
                        onClick={() => setListed(open ? null : provider.id)}
                      >
                        <ChevronRight size={12} aria-hidden="true" />
                        Models
                        <span className="accounts-meta">
                          {inMenu} of {section.models.length} in the model menu
                        </span>
                      </button>
                      {open ? (
                        <ul
                          className="accounts-models-list"
                          aria-label={`Models of ${provider.name} in the model menu`}
                        >
                          {section.models.map((model) => (
                            <li key={model.id}>
                              <label title={model.description ?? undefined}>
                                <input
                                  type="checkbox"
                                  checked={model.shown !== false}
                                  onChange={(event) =>
                                    show(section, model.id, event.currentTarget.checked)
                                  }
                                />
                                <span className="accounts-models-name">{model.name}</span>
                                {model.name !== model.id ? (
                                  <span className="accounts-meta">{model.id}</span>
                                ) : null}
                              </label>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                  ) : null}
                  {shown ? (
                    // biome-ignore lint/a11y/useSemanticElements: a fieldset would restyle the row
                    <div className="accounts-flow" role="group" aria-label={flowTitle(shown)}>
                      <div className="accounts-flow-head">
                        <p
                          className={shown.exit === undefined ? "accounts-note" : "accounts-error"}
                          role={shown.exit === undefined ? "status" : "alert"}
                        >
                          {flowStatus(shown)}
                        </p>
                        <button
                          type="button"
                          className="accounts-button"
                          aria-label={
                            shown.exit === undefined
                              ? `Cancel ${noun(shown.kind)} for ${shown.providerName}`
                              : `Close the ${noun(shown.kind)} terminal for ${shown.providerName}`
                          }
                          onClick={() => close(shown)}
                        >
                          {shown.exit === undefined ? "Cancel" : "Close"}
                        </button>
                      </div>
                      <div className="accounts-terminal">
                        <TerminalEmbed
                          key={shown.terminalId}
                          id={shown.terminalId}
                          title={flowTitle(shown)}
                          active={shown.exit === undefined}
                        />
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
