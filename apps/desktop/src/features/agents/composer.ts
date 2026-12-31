/**
 * What the text bar of a chat works out from the transcript. Pure functions,
 * so they can be tested without a view.
 */
import type { ChatItem, ChatStatus } from "./chat";

/**
 * The shell command in the text bar: what follows a `!` at its very start
 * ("" for the `!` alone). Null: the text is a message. A space before the `!`
 * makes it one that starts with a `!`.
 */
export function shellCommand(text: string): string | null {
  return text.startsWith("!") ? text.slice(1).trim() : null;
}

/** A message as it is put back in the text bar, where a `!` at its start would make it a command. */
export function asTyped(message: string): string {
  return shellCommand(message) === null ? message : ` ${message}`;
}

/** On the first line of a quote the app put in a text bar (`fenced`, textBar.ts). */
export const QUOTED = "quoted";

/**
 * True for a text with such a quote in it. Somebody else may have written the
 * quote, so the text is never run as a command, whatever is put before it:
 * a shell would run the lines of the quote too.
 */
export function holdsQuote(text: string): boolean {
  return /^[ \t]*`{3,}\S* quoted[ \t]*$/m.test(text);
}

/** The text is a command, for the person's shell (`!`) or with a name (`/`). */
export function isCommand(text: string): boolean {
  return shellCommand(text) !== null || text.trimStart().startsWith("/");
}

/**
 * The text bar's text with dictated words in place of what is selected
 * (`start` to `end`), apart from the words around them, and where the caret
 * goes: after them.
 */
export function withSpoken(
  text: string,
  start: number,
  end: number,
  spoken: string,
): { text: string; caret: number } {
  const before = text.slice(0, start);
  const after = text.slice(end);
  const head = `${before}${before && !/\s$/.test(before) ? " " : ""}${spoken}`;
  return { text: `${head}${after && !/^\s/.test(after) ? " " : ""}${after}`, caret: head.length };
}

/** The last item, but for the shell commands the person ran after it: they are no part of a turn. */
export function lastOfAgent(items: readonly ChatItem[]): ChatItem | undefined {
  let at = items.length - 1;
  while (items[at]?.type === "shell") at -= 1;
  return items[at];
}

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
  const last = lastOfAgent(items);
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
 * the transcript and the shell commands in it, then what was sent from this
 * view and is not in it (a command of the app, a message whose chat was
 * left). Each as it is typed. The same text twice in a row is there once.
 */
export function inputHistory(items: readonly ChatItem[], sent: readonly string[]): string[] {
  const said = items.flatMap((item) =>
    item.type === "user" ? [asTyped(item.text)] : item.type === "shell" ? [`!${item.command}`] : [],
  );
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
