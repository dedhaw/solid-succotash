/**
 * What the text bar of a chat works out from the transcript. Pure functions,
 * so they can be tested without a view.
 */
import type { ChatItem, ChatStatus } from "./chat";

/** The items of the turn that runs, or ran last: from its `user` message on. */
export function turnItems(items: readonly ChatItem[]): readonly ChatItem[] {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (items[index]?.type === "user") return items.slice(index);
  }
  return items;
}

/**
 * True when the agent works and nothing on screen says so: the "thinking"
 * dots show. A tool or a sub-agent that runs says so itself, wherever it is
 * in the turn (after Allow the last item is the permission, not the tool),
 * and so does text that is arriving.
 */
export function showsThinking(items: readonly ChatItem[], status: ChatStatus | undefined): boolean {
  if (status !== "working") return false;
  const last = items[items.length - 1];
  if (last?.type === "assistant" && last.streaming && last.text !== "") return false;
  return !turnItems(items).some(
    (item) => (item.type === "tool" || item.type === "subagent") && item.status === "running",
  );
}
