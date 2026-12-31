/** The least room between a menu and the edge of its pane. */
const GAP = 8;

/**
 * How far a menu that opens to the right from `anchor` has to move to the
 * left, in pixels, so that its pane does not cut it. Never further than the
 * pane's own left edge: a menu too wide for the pane keeps its start.
 */
export function shiftIntoPane(anchor: HTMLElement, width: number): number {
  let left = 0;
  let right = window.innerWidth;
  for (let node = anchor.parentElement; node; node = node.parentElement) {
    if (getComputedStyle(node).overflowX === "visible") continue;
    const box = node.getBoundingClientRect();
    left = Math.max(left, box.left);
    right = Math.min(right, box.right);
  }
  const start = anchor.getBoundingClientRect().left;
  const over = start + width - (right - GAP);
  return Math.max(0, Math.min(over, start - (left + GAP)));
}
