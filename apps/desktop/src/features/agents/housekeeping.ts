/**
 * Agents that sleep, and the daemon's settings for looking after chats
 * (docs/features/agents.md, "Agents that sleep").
 *
 *     chatAlive(chat)              // true also for a chat that is asleep
 *     noteTyping(chat);            // on each keystroke: its agent is not shut down now
 *     await fetchChatSettings();   // null on a daemon that has none
 */
import { api, DaemonError } from "../../lib/daemon";
import type { ChatSession } from "./chat";

/**
 * True for a chat that did not end: its agent's process is alive, or asleep,
 * which the next message ends without anyone having to know. What a person
 * sees must not differ between the two.
 */
export function chatAlive(chat: Pick<ChatSession, "running" | "asleep">): boolean {
  return chat.running || chat.asleep === true;
}

export interface ChatSettings {
  /** Seconds an agent sits idle before its process is shut down. 0: never. */
  sleep_after_secs: number;
}

const SETTINGS = "/api/agents/chat-settings";

/** The settings, or null on a daemon from before them. */
export async function fetchChatSettings(): Promise<ChatSettings | null> {
  try {
    return await api<ChatSettings>(SETTINGS);
  } catch (error) {
    if (error instanceof DaemonError && error.status === 404) return null;
    throw error;
  }
}

/** Changes what is given and nothing else. Returns all of them. */
export function updateChatSettings(patch: Partial<ChatSettings>): Promise<ChatSettings> {
  return api<ChatSettings>(SETTINGS, { method: "PATCH", body: patch });
}

/** How often the daemon is told, at most, that a person writes to a chat. */
export const TYPING_EVERY_MS = 60_000;
const told = new Map<string, number>();

/**
 * A person writes to this chat. Says so to the daemon, at most once a minute
 * for each chat, while there is an agent to keep. Never fails: at worst the
 * agent sleeps and the message wakes it.
 */
export function noteTyping(chat: Pick<ChatSession, "id" | "running">, now = Date.now()): void {
  if (!chat.running || now - (told.get(chat.id) ?? Number.NEGATIVE_INFINITY) < TYPING_EVERY_MS)
    return;
  told.set(chat.id, now);
  api(`/api/agents/chats/${encodeURIComponent(chat.id)}/typing`, { method: "POST" }).catch(
    () => {},
  );
}
