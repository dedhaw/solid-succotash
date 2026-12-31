/** The least room between a menu and the edge of its pane. */
const GAP = 8;

/**
 * Keeps an open menu inside its pane, which would cut it at the side. `anchor`
 * is the element the menu is placed against. The styles say where the menu
 * opens; it is only made narrower, and then moved, by as much as is missing.
 */
export function keepInPane(anchor: HTMLElement, menu: HTMLElement): void {
  let left = 0;
  let right = window.innerWidth;
  for (let node = anchor.parentElement; node; node = node.parentElement) {
    if (getComputedStyle(node).overflowX === "visible") continue;
    const box = node.getBoundingClientRect();
    left = Math.max(left, box.left);
    right = Math.min(right, box.right);
  }
  left += GAP;
  right -= GAP;
  if (menu.offsetWidth > right - left) {
    menu.style.minWidth = "0";
    menu.style.width = `${Math.max(0, right - left)}px`;
  }
  // Not the menu's own box: it is drawn smaller while it opens.
  const start = anchor.getBoundingClientRect().left + menu.offsetLeft;
  const fits = Math.max(left, Math.min(start, right - menu.offsetWidth));
  if (fits === start) return;
  menu.style.left = `${menu.offsetLeft + fits - start}px`;
  menu.style.right = "auto";
}
