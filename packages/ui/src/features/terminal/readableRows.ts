/**
 * Lets VoiceOver on a phone read the terminal. xterm draws each line as real
 * text but hides it from screen readers. Its own answer, `screenReaderMode`,
 * also lets every key into the hidden field, where the on-screen keyboard's
 * edits are read from (touchKeyboard.ts), and speaks all output as it comes:
 * with an agent that redraws its screen that never ends.
 */
import type { Terminal } from "@xterm/xterm";

/** Shows the lines of `term` to screen readers. Returns how to stop. */
export function readableRows(term: Terminal): () => void {
  const rows = term.element?.querySelector(".xterm-rows");
  if (!rows) return () => {};
  rows.removeAttribute("aria-hidden");
  const mark = () => {
    for (const row of rows.children) {
      // WebKit's own role: the line is one thing to read, whatever its colours.
      if (!row.hasAttribute("role")) row.setAttribute("role", "text");
    }
  };
  mark();
  // A terminal that grows has new lines.
  const watching = new MutationObserver(mark);
  watching.observe(rows, { childList: true });
  return () => watching.disconnect();
}
