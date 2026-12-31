/**
 * Agents that sleep, and the daemon's settings for looking after chats
 * (docs/features/agents.md, "Agents that sleep").
 *
 *     chatAlive(chat)              // true also for a chat that is asleep
 *     noteTyping(chat);            // on each keystroke: its agent is not shut down now
 *     await fetchChatSettings();   // null on a daemon that has none
 *     await fetchChatCleanup(30);  // which chats could be deleted
 *     await deleteChats(ids);      // for good; ask first
 */
import { api, DaemonError } from "../../lib/daemon";
import { type ChatSession, removeChat } from "./chat";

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
  /** Chats unused for this many days are deleted. 0: never. Missing on an older daemon, which deletes none. */
  delete_unused_days?: number;
  /** The daemon's Mac does not sleep by itself while an agent works. Missing where that is not possible. */
  keep_awake?: boolean;
  /** It is being kept awake right now. Told by the daemon, never sent. */
  awake_now?: boolean;
}

/** Chats that could be deleted, by id. */
export interface ChatCleanup {
  /** What deleting those unused for the days asked about would delete now. */
  unused: string[];
  /** Chats without a live agent whose worktree is gone. */
  worktree_gone: string[];
  /** Chats in which a shell command of the person's runs now. Deleting one ends it. */
  running_commands?: string[];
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

/** Asks what could go. Deletes nothing. Without `days`, `unused` is empty. */
export function fetchChatCleanup(days = 0): Promise<ChatCleanup> {
  return api<ChatCleanup>(`/api/agents/chat-cleanup?days=${days}`);
}

/**
 * What a confirmation has to add when a shell command (`!npm run dev`) runs in
 * one of these chats: deleting the chat ends it. "" if none does, or if the
 * daemon cannot say.
 */
export async function commandsWarning(ids: string[]): Promise<string> {
  let count = 0;
  try {
    const running = new Set((await fetchChatCleanup()).running_commands ?? []);
    count = ids.filter((id) => running.has(id)).length;
  } catch {
    // An older daemon: the question is asked without it.
  }
  if (count === 0) return "";
  if (count === 1) {
    const where = ids.length === 1 ? "it" : "one of them";
    return `A shell command is still running in ${where} and is stopped.`;
  }
  return `Shell commands are still running in ${count} of them and are stopped.`;
}

/** Deletes these chats for good. Returns how many could not be deleted. */
export async function deleteChats(ids: string[]): Promise<number> {
  let failed = 0;
  // One after the other: each may first have to end its agent.
  for (const id of ids) {
    try {
      await removeChat(id);
    } catch (error) {
      // Gone already is what was wanted.
      if (!(error instanceof DaemonError && error.status === 404)) failed += 1;
    }
  }
  return failed;
}

/** "1 chat", "3 chats". */
export const countChats = (count: number) => (count === 1 ? "1 chat" : `${count} chats`);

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
