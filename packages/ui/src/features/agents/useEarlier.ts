/**
 * Which part of a long transcript is in the page. A chat holds up to 5000
 * items; opening one draws only its newest blocks, and earlier ones are added
 * above them in steps, as the reader scrolls up to them or presses "Show
 * earlier messages". What is drawn stays drawn: new messages add to it, so no
 * row that is on screen, open or selected is ever taken away.
 *
 * Rows that come in above the reader must not move what they are reading. The
 * app's web view (WebKit) does not see to that by itself, so this does.
 */
import { type RefObject, useCallback, useLayoutEffect, useRef, useState } from "react";
import type { Block } from "./tools";

/** How many blocks (a message, a run of tool calls, a card) a chat opens with. */
export const FIRST = 200;
/** How many more come in at a time. */
export const STEP = 100;
/** Scrolling up to within this many pixels of the first row brings in more. */
const NEAR_PX = 1200;

/** How long a screen reader is told not to read out what comes in above. */
const QUIET_MS = 1000;

/** The first block that is drawn. */
interface From {
  /** The id of its first item. */
  id: string;
  /** It is the first of the chat: nothing is left out. */
  all: boolean;
}

const idOf = (block: Block | undefined): string | undefined =>
  block?.type === "item" ? block.item.id : block?.units[0]?.item.id;

const fromAt = (blocks: readonly Block[], index: number): From | null => {
  const id = idOf(blocks[index]);
  return id === undefined ? null : { id, all: index === 0 };
};

/** The index of the first block to draw. */
export function startOf(blocks: readonly Block[], from: From | null): number {
  const newest = Math.max(0, blocks.length - FIRST);
  if (from === null) return newest;
  const at = blocks.findIndex((block) => idOf(block) === from.id);
  if (at >= 0) return at;
  // The daemon let go of the oldest items, or it is another list altogether.
  return from.all ? 0 : newest;
}

/**
 * The index of the first block the person may have to act on: one that waits
 * for an answer, or a shell command of theirs that runs, which has the Stop
 * button; -1 when there is none.
 */
export function firstWaiting(blocks: readonly Block[]): number {
  return blocks.findIndex(
    (block) =>
      block.type === "item" &&
      (block.item.type === "shell"
        ? block.item.status === "running"
        : (block.item.type === "permission" || block.item.type === "question") &&
          block.item.status === "pending"),
  );
}

export interface Earlier {
  /** The index of the first block to draw. */
  start: number;
  /** Draws a step more, keeping what the reader sees where it is. */
  showEarlier: () => void;
  /** The transcript was scrolled up: draws more when its first row is near. */
  onScrolledUp: () => void;
}

/**
 * `scroller` is the transcript's scrolling element, `blocks` all there is to
 * draw. A card that waits for an answer is always drawn, however far up, and
 * so is a shell command that runs.
 *
 * To be called before `useTrayExclusion`: the rows are back in their place
 * when that hook looks which of them are level with the tray.
 */
export function useEarlier(
  scroller: RefObject<HTMLElement | null>,
  blocks: readonly Block[],
): Earlier {
  const [from, setFrom] = useState<From | null>(null);
  const start = startOf(blocks, from);
  // Settled with the first blocks there are, and again if that one has gone.
  const first = fromAt(blocks, start);
  if (first !== null && first.id !== from?.id) setFrom(first);

  /** The first row that was drawn before more came in, and where it was. */
  const place = useRef<{ row: Element; top: number } | null>(null);
  const reveal = useCallback(
    (index: number) => {
      const next = fromAt(blocks, index);
      if (next === null) return;
      const log = scroller.current?.querySelector(".ag-chat");
      const row = log?.querySelector(":scope > .ag-msg");
      if (row) place.current = { row, top: row.getBoundingClientRect().top };
      // The log reads out what is added to it: not a hundred old messages.
      log?.setAttribute("aria-live", "off");
      window.setTimeout(() => log?.setAttribute("aria-live", "polite"), QUIET_MS);
      setFrom(next);
    },
    [blocks, scroller],
  );

  // Before the paint: the row is back where it was, with the new ones above it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `from` is the trigger
  useLayoutEffect(() => {
    const kept = place.current;
    place.current = null;
    const node = scroller.current;
    if (!kept || !node || !kept.row.isConnected) return;
    const moved = kept.row.getBoundingClientRect().top - kept.top;
    if (moved !== 0) node.scrollTop += moved;
  }, [from, scroller]);

  const waiting = firstWaiting(blocks);
  useLayoutEffect(() => {
    if (waiting >= 0 && waiting < start) reveal(waiting);
  }, [waiting, start, reveal]);

  const showEarlier = useCallback(() => {
    if (start > 0) reveal(Math.max(0, start - STEP));
  }, [start, reveal]);
  const onScrolledUp = useCallback(() => {
    if (start > 0 && scroller.current && scroller.current.scrollTop < NEAR_PX) showEarlier();
  }, [start, scroller, showEarlier]);

  return { start, showEarlier, onScrolledUp };
}
