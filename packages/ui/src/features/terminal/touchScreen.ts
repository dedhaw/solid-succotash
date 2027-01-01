/**
 * A finger on the terminal. xterm knows a mouse only: a drag did nothing, so
 * what had scrolled away could not be read, and text could not be selected.
 *
 * A drag scrolls and glides on, a long press selects a word and a drag after
 * it selects more. A tap is left alone: the browser makes a click of it, which
 * opens the keyboard, follows a link, or reaches a program that uses the mouse.
 */
import type { Terminal } from "@xterm/xterm";

/** A finger that has moved this far is not tapping. */
const SLOP_PX = 8;
const LONG_PRESS_MS = 450;
/** How much of its speed a glide keeps each millisecond, as iOS has it. */
const GLIDE = 0.998;
/** Pixels per millisecond: slower than this is not a flick, or the end of one. */
const SLOWEST = 0.05;
/** The finger rested this long before it was lifted: not a flick. */
const REST_MS = 80;
/** For a program that uses the mouse: most scroll three lines for each turn of its wheel. */
const LINES_PER_TURN = 3;
/** Selecting this close to the top or the bottom scrolls. */
const EDGE_PX = 20;
const EDGE_MS = 60;

const IN_WORD = /[^\s"'`()[\]{}<>|,;]/;

/** A place in the whole buffer: its row times the columns, plus its column. */
type Cell = number;

/** The word at `at`, also where the terminal broke it over lines. Null on a blank. */
export function wordAt(term: Terminal, at: Cell): { start: Cell; end: Cell } | null {
  const { cols, buffer } = term;
  const inWord = (cell: Cell) => {
    const line = buffer.active.getLine(Math.floor(cell / cols));
    const found = line?.getCell(cell % cols);
    // The second half of a wide character has no text of its own.
    return found !== undefined && (found.getWidth() === 0 || IN_WORD.test(found.getChars()));
  };
  /** Whether the row that starts at `cell` goes on from the one above it. */
  const wrapped = (cell: Cell) => buffer.active.getLine(cell / cols)?.isWrapped === true;
  if (!inWord(at)) return null;
  let start = at;
  while (start > 0 && (start % cols !== 0 || wrapped(start)) && inWord(start - 1)) start -= 1;
  let end = at + 1;
  while ((end % cols !== 0 || wrapped(end)) && inWord(end)) end += 1;
  return { start, end };
}

/** Listens on `element`, which holds `term`. Returns how to stop. */
export function followTouch(term: Terminal, element: HTMLElement): () => void {
  let doing: "nothing" | "tap" | "scroll" | "select" = "nothing";
  let startX = 0;
  let startY = 0;
  let x = 0;
  let y = 0;
  let at = 0;
  let speed = 0;
  /** Pixels moved that do not make a whole line yet. */
  let rest = 0;
  let word = { start: 0, end: 0 };
  let press: ReturnType<typeof setTimeout> | undefined;
  let edge: ReturnType<typeof setInterval> | undefined;
  let frame = 0;

  const screen = () => (term.element?.querySelector(".xterm-screen") ?? element) as HTMLElement;
  const rowHeight = () => screen().getBoundingClientRect().height / term.rows || 1;

  /** Scrolls by so many lines, down for more than 0. False at the end of what there is. */
  const scrollLines = (lines: number): boolean => {
    const buffer = term.buffer.active;
    if (term.modes.mouseTrackingMode === "none" && buffer.type === "normal") {
      const was = buffer.viewportY;
      term.scrollLines(lines);
      return buffer.viewportY !== was;
    }
    // The program scrolls: xterm tells it of a wheel, with arrow keys or as the mouse.
    for (let turn = 0; turn < Math.abs(lines); turn += 1) {
      screen().dispatchEvent(
        new WheelEvent("wheel", {
          deltaY: Math.sign(lines),
          deltaMode: WheelEvent.DOM_DELTA_LINE,
          clientX: x,
          clientY: y,
          bubbles: true,
          cancelable: true,
        }),
      );
    }
    return true;
  };
  const scrollBy = (pixels: number): boolean => {
    rest += pixels;
    const step = rowHeight() * (term.modes.mouseTrackingMode === "none" ? 1 : LINES_PER_TURN);
    const lines = Math.trunc(rest / step);
    if (lines === 0) return true;
    rest -= lines * step;
    return scrollLines(lines);
  };

  const stopGlide = () => {
    cancelAnimationFrame(frame);
    frame = 0;
  };
  const glide = () => {
    let last = performance.now();
    const step = (now: number) => {
      const passed = Math.max(0, now - last);
      last = now;
      const more = scrollBy(speed * passed);
      speed *= GLIDE ** passed;
      frame = more && Math.abs(speed) > SLOWEST ? requestAnimationFrame(step) : 0;
    };
    frame = requestAnimationFrame(step);
  };

  const cellUnderFinger = (): Cell => {
    const box = screen().getBoundingClientRect();
    const within = (value: number, count: number) =>
      Math.min(count - 1, Math.max(0, Math.floor(value * count)));
    const col = within((x - box.left) / box.width, term.cols);
    const row = within((y - box.top) / box.height, term.rows);
    return (term.buffer.active.viewportY + row) * term.cols + col;
  };
  const select = (start: Cell, end: Cell) =>
    term.select(start % term.cols, Math.floor(start / term.cols), end - start);
  const selectToFinger = () => {
    const cell = cellUnderFinger();
    select(Math.min(word.start, cell), Math.max(word.end, cell + 1));
  };
  const startSelecting = () => {
    doing = "select";
    const cell = cellUnderFinger();
    const found = wordAt(term, cell);
    word = found ?? { start: cell, end: cell };
    if (found) select(word.start, word.end);
    else term.clearSelection();
    edge = setInterval(() => {
      const box = screen().getBoundingClientRect();
      const lines = y < box.top + EDGE_PX ? -1 : y > box.bottom - EDGE_PX ? 1 : 0;
      // Not before the finger moves: the word pressed may be on the last line.
      if (lines === 0 || Math.abs(y - startY) < SLOP_PX) return;
      if (term.buffer.active.type !== "normal") return;
      term.scrollLines(lines);
      selectToFinger();
    }, EDGE_MS);
  };

  const stopTimers = () => {
    clearTimeout(press);
    clearInterval(edge);
  };

  const onStart = (event: TouchEvent) => {
    stopTimers();
    const gliding = frame !== 0;
    stopGlide();
    const touch = event.touches[0];
    // Two fingers mean nothing here, and xterm's scrollbar is dragged by itself.
    if (!touch || event.touches.length > 1 || (event.target as Element).closest(".scrollbar")) {
      doing = "nothing";
      return;
    }
    x = startX = touch.clientX;
    y = startY = touch.clientY;
    at = event.timeStamp;
    speed = 0;
    rest = 0;
    // A finger that stops a glide only does that.
    doing = gliding ? "scroll" : "tap";
    if (!gliding) press = setTimeout(startSelecting, LONG_PRESS_MS);
  };
  const onMove = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (!touch || doing === "nothing") return;
    const moved = y - touch.clientY;
    if (doing === "tap") {
      if (Math.hypot(touch.clientX - startX, touch.clientY - startY) < SLOP_PX) return;
      clearTimeout(press);
      doing = "scroll";
    }
    if (event.cancelable) event.preventDefault();
    x = touch.clientX;
    y = touch.clientY;
    if (doing === "select") {
      selectToFinger();
      return;
    }
    const passed = Math.max(1, event.timeStamp - at);
    at = event.timeStamp;
    speed = 0.7 * (moved / passed) + 0.3 * speed;
    scrollBy(moved);
  };
  const onEnd = (event: TouchEvent) => {
    stopTimers();
    // No click of it: that would open the keyboard, or drop the selection.
    if (doing !== "tap" && doing !== "nothing" && event.cancelable) event.preventDefault();
    if (doing === "scroll" && event.timeStamp - at < REST_MS && Math.abs(speed) > SLOWEST) glide();
    doing = "nothing";
  };
  const onCancel = () => {
    stopTimers();
    doing = "nothing";
  };

  const stop = new AbortController();
  const options = { passive: false, signal: stop.signal };
  element.addEventListener("touchstart", onStart, options);
  element.addEventListener("touchmove", onMove, options);
  element.addEventListener("touchend", onEnd, options);
  element.addEventListener("touchcancel", onCancel, options);
  return () => {
    stop.abort();
    stopTimers();
    stopGlide();
  };
}
