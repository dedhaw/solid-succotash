import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toLines, watchCopies } from "./copyPulse";

const box = (left: number, top: number, right: number, bottom: number) => ({
  left,
  top,
  right,
  bottom,
});
const pulse = () => document.querySelector<HTMLElement>(".copy-pulse");
const copy = (from: Element) => from.dispatchEvent(new Event("copy", { bubbles: true }));

let stop: () => void;
beforeEach(() => {
  vi.useFakeTimers();
  // jsdom lays nothing out: each piece of text is one line of the page.
  Range.prototype.getClientRects = () => [box(10, 20, 110, 36)] as unknown as DOMRectList;
  stop = watchCopies();
});
afterEach(() => {
  stop();
  window.getSelection()?.removeAllRanges();
  document.body.innerHTML = "";
  Reflect.deleteProperty(Range.prototype, "getClientRects");
  vi.useRealTimers();
});

function select(html: string): HTMLElement {
  document.body.innerHTML = html;
  const element = document.body.firstElementChild as HTMLElement;
  window.getSelection()?.selectAllChildren(element);
  return element;
}

it("makes one box of each line, and lines close together touch", () => {
  expect(
    toLines([box(50, 1, 90, 15), box(0, 0, 50, 16), box(0, 20, 30, 36), box(0, 100, 30, 116)]),
  ).toEqual([box(0, 0, 90, 18), box(0, 18, 30, 36), box(0, 100, 30, 116)]);
});

it("lights up copied text for a moment, also when the event is stopped", () => {
  const text = select("<p>Hello</p>");
  text.addEventListener("copy", (event) => event.stopPropagation());
  copy(text);
  expect(pulse()?.style.left).toBe("8px");
  expect(pulse()?.style.width).toBe("104px");
  copy(text);
  expect(document.querySelectorAll(".copy-pulse")).toHaveLength(1);
  vi.advanceTimersByTime(1000);
  expect(pulse()).toBeNull();
});

it("goes when the text scrolls from under it", () => {
  copy(select("<p>Hello</p>"));
  expect(pulse()).not.toBeNull();
  document.body.dispatchEvent(new Event("scroll"));
  expect(pulse()).toBeNull();
});

it("leaves out what cannot be selected, and does nothing with no selection", () => {
  copy(select('<p><span style="user-select: none">Copy</span></p>'));
  expect(pulse()).toBeNull();
  const text = select("<p>Hello</p>");
  window.getSelection()?.removeAllRanges();
  copy(text);
  expect(pulse()).toBeNull();
});

it("lights up text that is selectable inside what is not, as the whole app is", () => {
  copy(select('<div style="user-select: none"><p style="user-select: text">Hello</p></div>'));
  expect(pulse()).not.toBeNull();
  copy(select('<div style="user-select: none"><p><span>Label</span></p></div>'));
  expect(pulse()).toBeNull();
});

it("lights up a terminal's own selection", () => {
  document.body.innerHTML =
    '<div class="xterm"><div class="xterm-selection"><div></div></div><textarea></textarea></div>';
  for (const element of document.querySelectorAll(".xterm, .xterm-selection > div")) {
    element.getBoundingClientRect = () => box(0, 0, 80, 16) as DOMRect;
  }
  copy(document.querySelector("textarea") as Element);
  expect(pulse()?.style.width).toBe("84px");
});
