/**
 * Which providers that can chat are run in a terminal all the same, because
 * the person wants the CLI's own screen. Kept on this device.
 *
 *     setRunIn("codex", "terminal"); // from the next new agent on
 *
 * Everything that offers agents reads a provider's `chat`; `useAgentData`
 * takes it away from these, so nothing else has to know. A chat that is there
 * stays a chat.
 */
const KEY = "agents.runInTerminal";

export type RunIn = "chat" | "terminal";

/** Provider ids, in no order. Whatever else is stored there is ignored. */
export function terminalProviders(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export function storeRunIn(providerId: string, runIn: RunIn): void {
  const others = terminalProviders().filter((id) => id !== providerId);
  try {
    localStorage.setItem(KEY, JSON.stringify(runIn === "chat" ? others : [...others, providerId]));
  } catch {
    // Private mode: the choice cannot be kept.
  }
}
