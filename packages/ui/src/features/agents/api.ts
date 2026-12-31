import { api } from "../../lib/daemon";
import type {
  LoginStarted,
  Provider,
  ProviderModels,
  Session,
  SpawnedWorktree,
  StartSession,
} from "./types";

/** Anything that is not a list (an older daemon, a proxy's error page) counts as empty. */
function list<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

export async function fetchProviders(): Promise<Provider[]> {
  return list<Provider>(await api("/api/agents/providers"));
}

/**
 * The models to choose from, by provider: only providers that are installed
 * and not signed out. Rejects with status 404 on a daemon from before models.
 */
export async function fetchModels(): Promise<ProviderModels[]> {
  return list<ProviderModels>(await api("/api/agents/models")).map((entry) => ({
    ...entry,
    default_label: entry.default_label ?? null,
    models: list(entry.models),
  }));
}

/** Has the model menu show one model of a provider, or leave it out. */
export function showModel(provider: string, model: string, shown: boolean): Promise<void> {
  return api<void>("/api/agents/models/shown", {
    method: "PUT",
    body: { provider, model, shown },
  });
}

export async function fetchSessions(): Promise<Session[]> {
  return list<Session>(await api("/api/agents/sessions"));
}

/**
 * Every worktree an agent created that is still there. The daemon keeps this
 * after the agent's session is gone.
 */
export async function fetchSpawned(): Promise<SpawnedWorktree[]> {
  return list<SpawnedWorktree>(await api("/api/agents/spawned"));
}

export function startSession(request: StartSession): Promise<Session> {
  return api<Session>("/api/agents/sessions", { method: "POST", body: request });
}

/** Removes an ended session from the list. */
export function forgetSession(id: string): Promise<void> {
  return api<void>(`/api/agents/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** Starts the provider's own sign-in flow in a terminal on the daemon's machine. */
export function startLogin(providerId: string): Promise<LoginStarted> {
  return api<LoginStarted>(`/api/agents/providers/${encodeURIComponent(providerId)}/login`, {
    method: "POST",
  });
}

/**
 * Starts the provider's own sign-out command in a terminal on the daemon's
 * machine. The app deletes nothing itself.
 */
export function startLogout(providerId: string): Promise<LoginStarted> {
  return api<LoginStarted>(`/api/agents/providers/${encodeURIComponent(providerId)}/logout`, {
    method: "POST",
  });
}

/**
 * Stops a running agent by ending its process. The terminal stays, so what the
 * agent printed can still be read. That route belongs to the terminal feature;
 * the agents service notices the exit by itself.
 */
export function stopTerminal(terminalId: string): Promise<void> {
  return api<void>(`/api/terminal/${encodeURIComponent(terminalId)}/kill`, { method: "POST" });
}

/**
 * Removes a terminal, ending whatever still runs in it. For the short-lived
 * sign-in and sign-out terminals, which have nothing worth keeping.
 */
export function removeTerminal(terminalId: string): Promise<void> {
  return api<void>(`/api/terminal/${encodeURIComponent(terminalId)}`, { method: "DELETE" });
}

/**
 * Ids of the terminals that still exist (the terminal feature's list). A
 * session outlives its terminal when the user closes the terminal's tab.
 */
export async function fetchTerminalIds(): Promise<Set<string>> {
  const terminals = list<{ id?: unknown }>(await api("/api/terminal"));
  return new Set(
    terminals.flatMap((terminal) => (typeof terminal.id === "string" ? [terminal.id] : [])),
  );
}
