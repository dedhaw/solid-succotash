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

/** How long `typeInto` waits for the terminal to take it. */
const TYPE_PATIENCE_MS = 5000;
/** How long it waits for a shell that was just started to show its prompt. */
const PROMPT_PATIENCE_MS = 2500;
/** A prompt comes in pieces: this long after the last one it is taken as whole. */
const PROMPT_SETTLE_MS = 150;

/**
 * Types text into a terminal, as if on its keyboard: for a feature that runs
 * a command in the user's shell and is not the terminal's view. `\r` is Enter.
 * Rejects when the terminal is not there or does not answer.
 *
 * It waits until the terminal has shown something (a new shell its prompt),
 * so that what is typed is not printed once before the prompt and again after.
 */
export function typeInto(id: string, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(terminalSocketUrl(id));
    socket.binaryType = "arraybuffer";
    let typed = false;
    let settle: ReturnType<typeof setTimeout> | null = null;
    const type = () => {
      if (typed || socket.readyState !== WebSocket.OPEN) return;
      typed = true;
      socket.send(new TextEncoder().encode(text));
      socket.close();
    };
    const giveUp = setTimeout(() => socket.close(), TYPE_PATIENCE_MS);
    socket.onmessage = (event) => {
      if (typed) return;
      if (settle) clearTimeout(settle);
      // The first frame says the terminal is attached; output comes as bytes.
      const shown = typeof event.data !== "string";
      settle = setTimeout(type, shown ? PROMPT_SETTLE_MS : PROMPT_PATIENCE_MS);
    };
    socket.onclose = () => {
      clearTimeout(giveUp);
      if (settle) clearTimeout(settle);
      if (typed) resolve();
      else reject(new Error("The terminal did not answer."));
    };
  });
}
