/**
 * What is copied answers: the selection swells a little and a band of light
 * runs over it. It is drawn over the page from where the selected text is,
 * and nothing in the page changes, so the selection stays as it was.
 *
 * `watchCopies()` once per window covers every copy of selected text,
 * terminals too. Text a button puts on the clipboard has no selection: the
 * button says "Copied" itself.
 */
import "./copy-pulse.css";

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** How far the shape reaches past the text, and how round its corners are. */
const PAD = 2;
const RADIUS = 5;
/** A small selection takes the first, one as tall as a window both. */
const BASE_MS = 560;
const TALL_MS = 240;
/** A selection of a whole long chat: what is past this many pieces of text has no light. */
const MAX_TEXTS = 4000;

const meet = (a: Box, b: Box): Box => ({
  left: Math.max(a.left, b.left),
  top: Math.max(a.top, b.top),
  right: Math.min(a.right, b.right),
  bottom: Math.min(a.bottom, b.bottom),
});

const isEmpty = (box: Box) => box.right - box.left < 1 || box.bottom - box.top < 1;

/** One box for each line: pieces of text side by side are one, and lines close together touch. */
export function toLines(boxes: readonly Box[]): Box[] {
  const lines: Box[] = [];
  for (const box of [...boxes].sort((a, b) => a.top - b.top || a.left - b.left)) {
    const line = lines.at(-1);
    const shared = line ? Math.min(line.bottom, box.bottom) - Math.max(line.top, box.top) : 0;
    if (line && shared > Math.min(line.bottom - line.top, box.bottom - box.top) / 2) {
      line.left = Math.min(line.left, box.left);
      line.top = Math.min(line.top, box.top);
      line.right = Math.max(line.right, box.right);
      line.bottom = Math.max(line.bottom, box.bottom);
    } else {
      lines.push({ ...box });
    }
  }
  for (const [index, line] of lines.entries()) {
    const next = lines[index + 1];
    if (!next || next.top - line.bottom > line.bottom - line.top) continue;
    const middle = (line.bottom + next.top) / 2;
    line.bottom = middle;
    next.top = middle;
  }
  return lines;
}

/** The selected text's boxes, less what is scrolled away or cannot be selected. */
function textBoxes(range: Range): Box[] {
  const view: Box = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  // Whether an element's text can be selected. The app's default is that it
  // cannot (app/shell.css), so a `none` above is undone by a `text` below it:
  // `auto` is the only value that takes the parent's answer.
  const open = new Map<Element, boolean>();
  const openOf = (element: Element | null): boolean => {
    if (!element) return true;
    const known = open.get(element);
    if (known !== undefined) return known;
    const style = getComputedStyle(element);
    const value = style.userSelect || style.webkitUserSelect || "auto";
    const answer = value === "auto" ? openOf(element.parentElement) : value !== "none";
    open.set(element, answer);
    return answer;
  };
  // Where an element's text is not scrolled away.
  const clips = new Map<Element, Box>();
  const clipOf = (element: Element | null): Box => {
    if (!element) return view;
    const known = clips.get(element);
    if (known) return known;
    let box = clipOf(element.parentElement);
    const style = getComputedStyle(element);
    if (`${style.overflowX}${style.overflowY}` !== "visiblevisible")
      box = meet(box, element.getBoundingClientRect());
    clips.set(element, box);
    return box;
  };
  // What can be seen of an element's text: null for none of it.
  const seenOf = (element: Element | null): Box | null =>
    openOf(element) ? clipOf(element) : null;

  const boxes: Box[] = [];
  const root = range.commonAncestorContainer;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node: Node | null = root.nodeType === Node.TEXT_NODE ? root : walker.nextNode();
  for (let count = 0; node && count < MAX_TEXTS; node = walker.nextNode()) {
    if (!range.intersectsNode(node)) continue;
    count += 1;
    const clip = seenOf(node.parentElement);
    if (!clip || isEmpty(clip)) continue;
    const part = document.createRange();
    part.selectNodeContents(node);
    if (node === range.startContainer) part.setStart(node, range.startOffset);
    if (node === range.endContainer) part.setEnd(node, range.endOffset);
    for (const rect of part.getClientRects()) {
      const box = meet(rect, clip);
      if (!isEmpty(box)) boxes.push(box);
    }
  }
  return boxes;
}

/** A terminal draws its own selection: a box for each part of it. */
function terminalBoxes(terminal: Element): Box[] {
  const clip = terminal.getBoundingClientRect();
  return Array.from(terminal.querySelectorAll(".xterm-selection > div"), (part) =>
    meet(part.getBoundingClientRect(), clip),
  ).filter((box) => !isEmpty(box));
}

let clear: (() => void) | null = null;

function draw(boxes: readonly Box[]) {
  clear?.();
  const lines = toLines(boxes);
  const first = lines[0];
  if (!first) return;
  const all = lines.reduce<Box>(
    (sum, line) => ({
      left: Math.min(sum.left, line.left),
      top: Math.min(sum.top, line.top),
      right: Math.max(sum.right, line.right),
      bottom: Math.max(sum.bottom, line.bottom),
    }),
    first,
  );
  const width = all.right - all.left + 2 * PAD;
  const height = all.bottom - all.top + 2 * PAD;
  const outline = lines
    .map((line) => {
      const w = line.right - line.left + 2 * PAD;
      const h = line.bottom - line.top + 2 * PAD;
      const r = Math.min(RADIUS, w / 2, h / 2);
      const arc = (x: number, y: number) => `a${r} ${r} 0 0 1 ${x} ${y}`;
      return (
        `M${line.left - all.left + r} ${line.top - all.top}h${w - 2 * r}${arc(r, r)}` +
        `v${h - 2 * r}${arc(-r, r)}h${2 * r - w}${arc(-r, -r)}v${2 * r - h}${arc(r, -r)}z`
      );
    })
    .join("");

  const pulse = document.createElement("div");
  pulse.className = "copy-pulse";
  pulse.setAttribute("aria-hidden", "true");
  const shape = document.createElement("div");
  shape.className = "copy-pulse-shape";
  shape.style.clipPath = `path("${outline}")`;
  const light = document.createElement("div");
  light.className = "copy-pulse-light";
  shape.append(light);
  pulse.append(shape);
  const ms = Math.round(BASE_MS + TALL_MS * Math.min(1, height / window.innerHeight));
  pulse.style.left = `${all.left - PAD}px`;
  pulse.style.top = `${all.top - PAD}px`;
  pulse.style.width = `${width}px`;
  pulse.style.height = `${height}px`;
  pulse.style.setProperty("--copy-pulse-ms", `${ms}ms`);
  // About as many pixels for a word as for a page: a page must not jump.
  pulse.style.setProperty(
    "--copy-pulse-scale",
    `${1 + Math.min(0.04, 8 / Math.max(width, height))}`,
  );
  document.body.append(pulse);

  const end = () => {
    clearTimeout(timer);
    window.removeEventListener("scroll", end, true);
    window.removeEventListener("resize", end);
    pulse.remove();
    if (clear === end) clear = null;
  };
  const timer = setTimeout(end, ms);
  // The text moves from under it.
  window.addEventListener("scroll", end, true);
  window.addEventListener("resize", end);
  clear = end;
}

/** Lights up what is selected: in the terminal `target` is in, else in the page. */
export function pulseSelection(target: EventTarget | null) {
  const element = target instanceof Element ? target : null;
  const terminal = element?.closest(".xterm");
  if (terminal) {
    draw(terminalBoxes(terminal));
    return;
  }
  // A text field's selection is its own, and where it is cannot be asked.
  if (element?.closest("input, textarea")) return;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
  const range = selection.getRangeAt(0);
  // jsdom has no layout to ask.
  if (typeof range.getClientRects !== "function") return;
  draw(textBoxes(range));
}

/** Answers every copy in this window. Returns how to stop. */
export function watchCopies(): () => void {
  // On the way down: the editor and the terminal keep the event to themselves.
  const onCopy = (event: ClipboardEvent) => pulseSelection(event.target);
  document.addEventListener("copy", onCopy, true);
  return () => {
    document.removeEventListener("copy", onCopy, true);
    clear?.();
  };
}
