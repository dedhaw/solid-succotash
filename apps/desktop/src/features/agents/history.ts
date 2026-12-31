/**
 * What the chat history list (`ChatHistory.tsx`) and the labels that name a
 * chat are made from. Pure.
 *
 *     const rows = historyRows(chatsOf(workspace, chats), "login"); // newest first
 *     const mark = chatMark(rows[0]);         // "working" | "needs" | "ended" | null
 *     const title = chatTitle(chat, "Claude Code"); // null when it says nothing new
 *     const again = retryItem(items);         // the message Retry sends, or null
 */
import type { ChatItem, ChatSession, UserItem } from "./chat";
import { chatAlive } from "./housekeeping";

/** The longest title the daemon takes. */
export const TITLE_MAX = 120;

/** What a row says of its chat's state. Null: it waits for a message, nothing to say. */
export type ChatMark = "working" | "needs" | "ended";

/**
 * A chat that waits for a person says so first: a request nobody answered is
 * what "needs" means, whatever the status says. "ended": its agent has gone
 * (it may still be continued, see `ChatSession.resumable`). One that is
 * asleep did not end: there is nothing to say of it.
 */
export function chatMark(
  chat: Pick<
    ChatSession,
    | "status"
    | "still_working"
    | "running"
    | "asleep"
    | "pending"
    | "resumable"
    | "forked_from"
    | "cost_usd"
  >,
): ChatMark | null {
  if (chat.status === "needs" || chat.pending.length > 0) return "needs";
  if (chat.status === "working" || chat.still_working) return "working";
  // A copy nobody has spoken to yet: its agent has not gone, it was never there.
  if (chat.forked_from && chat.resumable && chat.cost_usd === null) return null;
  return chatAlive(chat) ? null : "ended";
}

/** True while the chat is in the middle of a turn. */
export function midTurn(chat: Pick<ChatSession, "status">): boolean {
  return chat.status === "working" || chat.status === "needs";
}

/**
 * A chat's title where its harness is already named: null when the title is
 * empty or only repeats the harness (the daemon's title for a chat started
 * without a prompt).
 */
export function chatTitle(
  chat: Pick<ChatSession, "title"> | undefined,
  harness: string,
): string | null {
  const title = chat?.title.trim() ?? "";
  return title === "" || title === harness ? null : title;
}

/**
 * The chats the list shows: the one updated last first, and only those whose
 * title has what is typed in it (any case). Nothing typed shows all.
 */
export function historyRows<C extends Pick<ChatSession, "id" | "title" | "updated_at_ms">>(
  chats: readonly C[],
  typed: string,
): C[] {
  const wanted = typed.trim().toLowerCase();
  return chats
    .filter((chat) => wanted === "" || chat.title.toLowerCase().includes(wanted))
    .sort((a, b) => b.updated_at_ms - a.updated_at_ms || a.id.localeCompare(b.id));
}

/** A title as the daemon takes it: one line, no white space around it. */
export function cleanTitle(typed: string): string {
  return typed.replace(/\s+/g, " ").trim();
}

/**
 * The message "Retry" sends again: the last message of the person, when the
 * turn it began is the last one and it failed, was stopped, or lost its
 * agent. Null otherwise: the last turn ended well or still runs, or the
 * agent began it by itself.
 */
export function retryItem(all: readonly ChatItem[]): UserItem | null {
  // The person's own shell commands are no part of any turn.
  const items = all.filter((item) => item.type !== "shell");
  let at = items.length - 1;
  const last = items[at];
  if (!last) return null;
  if (last.type === "error") {
    // The agent died. After a turn that ended well there is nothing to do again.
    at -= 1;
    const before = items[at];
    if (before?.type === "result") {
      if (before.ok) return null;
      at -= 1;
    }
  } else if (last.type === "result" && !last.ok) at -= 1;
  else return null;
  for (; at >= 0; at -= 1) {
    const item = items[at];
    if (!item || item.type === "result") return null;
    if (item.type === "user") return item;
  }
  return null;
}

/** The words of that message (`retryItem`). */
export function retryOf(items: readonly ChatItem[]): string | null {
  return retryItem(items)?.text ?? null;
}
