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
    // What runs in the background says nothing about the agent: it has gone on.
    (item) =>
      (item.type === "tool" || item.type === "subagent") &&
      item.status === "running" &&
      !item.background,
  );
}

/**
 * What Up in the text bar goes back through, oldest first: the messages of
 * the transcript, then what was sent from this view and is not in it (a
 * command of the app, a message whose chat was left). The same text twice in
 * a row is there once.
 */
export function inputHistory(items: readonly ChatItem[], sent: readonly string[]): string[] {
  const said = items.flatMap((item) => (item.type === "user" ? [item.text] : []));
  const known = new Set(said);
  const history: string[] = [];
  for (const text of [...said, ...sent.filter((each) => !known.has(each))]) {
    if (text.trim() !== "" && history[history.length - 1] !== text) history.push(text);
  }
  return history;
}

/** A list over the text bar keeps this far from the bar and from the pane's top. */
const MENU_GAP_PX = 8;
/** It is never shorter than this: about two rows. */
const MENU_MIN_PX = 72;

/**
 * How tall a list over the text bar may be, given how far the bar's top is
 * from the top of the pane (`room`, in pixels): what is left once the gaps
 * are taken off. CSS caps it further (`.ag-slash`).
 */
export function menuRoom(room: number): number {
  return Math.max(MENU_MIN_PX, Math.floor(room) - 2 * MENU_GAP_PX);
}
