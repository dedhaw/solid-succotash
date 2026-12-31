import { api, wsUrl } from "../../lib/daemon";
import type { CreateTerminal, TerminalInfo } from "./types";

export async function listTerminals(signal?: AbortSignal): Promise<TerminalInfo[]> {
  const terminals = await api<TerminalInfo[]>("/api/terminal", { signal });
  return Array.isArray(terminals) ? terminals : [];
}

export function createTerminal(request: CreateTerminal = {}): Promise<TerminalInfo> {
  return api<TerminalInfo>("/api/terminal", { method: "POST", body: request });
}

/** Kills the process if it is still running and removes the terminal. */
export async function removeTerminal(id: string): Promise<void> {
  await api(`/api/terminal/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** Forgets what the terminal printed, but for the line being written. Its views follow by themselves. */
export async function clearTerminal(id: string): Promise<void> {
  await api(`/api/terminal/${encodeURIComponent(id)}/clear`, { method: "POST" });
}

/** URL of the WebSocket that carries one terminal's output and input. */
export function terminalSocketUrl(id: string): string {
  return wsUrl(`/api/terminal/${encodeURIComponent(id)}/ws`);
}
