/**
 * The transcript wraps around the Environment tray. The tray floats over the
 * top-right of a lone agent pane and is only as tall as its content, so the
 * rows level with it end to its left and the rows under it run the pane's
 * whole width.
 *
 * The unit is a block, not a line: a row, or one paragraph, list item or code
 * block of a long message. A block keeps clear of the tray while its top edge
 * is above the tray's bottom edge. So text is wrapped again only when a block
 * crosses that one line, never line by line as the transcript scrolls, and
 * nothing above a block that changes ever moves.
 *
 * Everything here is in viewport coordinates: the tray is fixed there while
 * the transcript scrolls past it, so no scroll offset is needed.
 *
 * The marks, read by agent.css:
 * - `data-tray-wrap` on a container: its children keep clear of the tray...
 * - `data-tray-free` on one child: ...up to this one. It and all after it are
 *   under the tray's bottom edge and are left alone.
 * A child that is cut by the edge and made of blocks is a container in turn.
 */

export interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface Exclusion {
  /** A block whose top is above this line (viewport y) keeps clear of the tray. */
  edge: number;
  /** How much of the content's right side such a block leaves free, in pixels. */
  clear: number;
}

/** Space between the text and the tray's left edge. */
export const GAP_X = 24;
/** A block this close under the tray still counts as level with it. */
export const GAP_Y = 12;
/** Text is never squeezed narrower than this to clear the tray. */
export const MIN_TEXT = 200;
/** How deep a block is taken apart: message, its blocks, a list's items. */
const MAX_DEPTH = 3;

/**
 * What the transcript must keep clear of, or null when the tray is not over
 * it. `content` is the box the rows are laid out in (inside the padding).
 */
export function exclusion(tray: Box | null, scroller: Box, content: Box): Exclusion | null {
  if (!tray || tray.bottom <= tray.top) return null;
  // Not laid out (a hidden tab), or the tray is beside or outside the transcript.
  if (scroller.bottom <= scroller.top) return null;
  if (tray.left >= content.right || tray.right <= content.left) return null;
  if (tray.bottom <= scroller.top || tray.top >= scroller.bottom) return null;
  const wanted = content.right - tray.left + GAP_X;
  const most = Math.max(0, content.right - content.left - MIN_TEXT);
  const clear = Math.round(Math.min(wanted, most));
  if (clear <= 0) return null;
  return { edge: tray.bottom + GAP_Y, clear };
}

/**
 * The index of the first of `count` blocks whose top is at or under `edge`,
 * or `count` when all are above it. Blocks are in reading order, so their
 * tops only grow: a binary search. `top` answers null for a block that is not
 * drawn; such a block is skipped.
 */
export function firstBelow(
  count: number,
  top: (index: number) => number | null,
  edge: number,
): number {
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = (low + high) >> 1;
    // The nearest drawn block at or after the middle.
    let probe = middle;
    let value = top(probe);
    while (value === null && probe + 1 < high) {
      probe += 1;
      value = top(probe);
    }
    if (value === null || value >= edge) high = middle;
    else low = probe + 1;
  }
  // The answer is a drawn block.
  while (low < count && top(low) === null) low += 1;
  return low;
}

/** How the planner reads the page. The real one measures; tests pass their own. */
export interface Reader {
  /** The block's top and bottom, or null when it is not drawn. */
  box: (element: Element) => { top: number; bottom: number } | null;
  /** The block is a plain stack of blocks, so its children can be told apart. */
  splits: (element: Element) => boolean;
}

export interface Marks {
  wrap: Element[];
  free: Element[];
}

/** Which elements get which mark, for the blocks under `root`. Reads only. */
export function plan(root: Element, edge: number, read: Reader): Marks {
  const marks: Marks = { wrap: [], free: [] };
  let container: Element | null = root;
  for (let depth = 0; container && depth < MAX_DEPTH; depth += 1) {
    marks.wrap.push(container);
    const blocks: HTMLCollection = container.children;
    const first = firstBelow(blocks.length, (index) => topOf(blocks[index], read), edge);
    const free = blocks[first];
    if (free) marks.free.push(free);
    // The last block above the edge may reach under it: look inside.
    container = null;
    for (let index = first - 1; index >= 0; index -= 1) {
      const block = blocks[index];
      const box = block ? read.box(block) : null;
      if (!block || !box) continue;
      if (box.bottom > edge && read.splits(block)) container = block;
      break;
    }
  }
  return marks;
}

function topOf(element: Element | undefined, read: Reader): number | null {
  return element ? (read.box(element)?.top ?? null) : null;
}

const STACKS = new Set(["block", "flow-root", "list-item"]);
const BLOCKS = new Set(["block", "flow-root", "list-item", "flex", "grid", "table"]);
const CLEAR = new Set(["", "transparent", "rgba(0, 0, 0, 0)"]);

/**
 * True for a plain stack of blocks: no text of its own beside them and no box
 * of its own (border, background, clipping) that would stay under the tray
 * while its children step aside. `data-tray-whole` opts an element out.
 */
export function splits(element: Element): boolean {
  if (element.hasAttribute("data-tray-whole") || element.childElementCount === 0) return false;
  const style = getComputedStyle(element);
  if (!STACKS.has(style.display)) return false;
  if (style.overflowX !== "visible" || style.overflowY !== "visible") return false;
  if (Number.parseFloat(style.borderTopWidth) > 0 || Number.parseFloat(style.borderLeftWidth) > 0)
    return false;
  if (!CLEAR.has(style.backgroundColor) || style.backgroundImage !== "none") return false;
  for (const node of element.childNodes) {
    if (node.nodeType === 3 && (node.textContent ?? "").trim() !== "") return false;
  }
  for (const child of element.children) {
    if (!BLOCKS.has(getComputedStyle(child).display)) return false;
  }
  return true;
}

/** The reader for a real page. `splits` is remembered until the block's children change. */
export function pageReader(): Reader {
  const known = new WeakMap<Element, { count: number; answer: boolean }>();
  return {
    box: (element) => {
      const rect = element.getBoundingClientRect();
      // Not drawn (display: none): it has no place in the order.
      if (rect.width === 0 && rect.height === 0 && rect.top === 0) return null;
      return { top: rect.top, bottom: rect.bottom };
    },
    splits: (element) => {
      const count = element.childElementCount;
      const seen = known.get(element);
      if (seen && seen.count === count) return seen.answer;
      const answer = splits(element);
      known.set(element, { count, answer });
      return answer;
    },
  };
}

/**
 * Puts the marks on the page and takes the old ones off. `had` is what the
 * last call returned; only what differs is written, so a call that changes
 * nothing costs no layout.
 */
export function mark(had: Marks, next: Marks): Marks {
  swap(had.wrap, next.wrap, "data-tray-wrap");
  swap(had.free, next.free, "data-tray-free");
  return next;
}

function swap(had: Element[], next: Element[], name: string) {
  for (const element of had) {
    if (!next.includes(element)) element.removeAttribute(name);
  }
  for (const element of next) {
    if (!element.hasAttribute(name)) element.setAttribute(name, "");
  }
}

export const NO_MARKS: Marks = { wrap: [], free: [] };
