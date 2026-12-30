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

/** URL of the WebSocket that carries one terminal's output and input. */
export function terminalSocketUrl(id: string): string {
  return wsUrl(`/api/terminal/${encodeURIComponent(id)}/ws`);
}
