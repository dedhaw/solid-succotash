import { api } from "../../lib/daemon";
import type { LoginStarted, Provider, Session, StartSession } from "./types";

/** Anything that is not a list (an older daemon, a proxy's error page) counts as empty. */
function list<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

export async function fetchProviders(): Promise<Provider[]> {
  return list<Provider>(await api("/api/agents/providers"));
}

export async function fetchSessions(): Promise<Session[]> {
  return list<Session>(await api("/api/agents/sessions"));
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
 * Stops a running agent by closing its terminal. That route belongs to the
 * terminal feature; the agents service notices the exit by itself.
 */
export function stopTerminal(terminalId: string): Promise<void> {
  return api<void>(`/api/terminal/${encodeURIComponent(terminalId)}`, { method: "DELETE" });
}
