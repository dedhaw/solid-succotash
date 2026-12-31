import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { follow, isCovered } from "./follow";

/** Gives an element a rectangle: jsdom lays nothing out. */
function at(element: HTMLElement, left: number, top: number, width: number, height: number) {
  element.getBoundingClientRect = () =>
    ({ left, top, width, height, right: left + width, bottom: top + height }) as DOMRect;
  return element;
}

function add(role: string, parent: HTMLElement = document.body) {
  const element = document.createElement("div");
  element.setAttribute("role", role);
  parent.append(element);
  return element;
}

const VIEW = { x: 100, y: 100, width: 400, height: 300 };
let frame: HTMLElement;

beforeEach(() => {
  frame = document.createElement("div");
  document.body.append(frame);
});

afterEach(() => {
  document.body.replaceChildren();
  Reflect.deleteProperty(document, "elementFromPoint");
});

describe("whether something is drawn over a page", () => {
  it("is a menu that overlaps it, not one beside it", () => {
    const menu = at(add("menu"), 480, 120, 200, 100);
    expect(isCovered(frame, VIEW)).toBe(true);
    for (const [left, top] of [
      [500, 120],
      [-100, 120],
      [200, 400],
      [200, 0],
    ] as const) {
      at(menu, left, top, 200, 100);
      expect(isCovered(frame, VIEW), `menu at ${left},${top}`).toBe(false);
    }
  });

  it("is not a menu that is closed, faded out, or part of the page's own frame", () => {
    at(add("menu"), 200, 200, 0, 0);
    at(add("dialog", frame), 200, 200, 100, 100);
    const faded = at(add("tooltip"), 200, 200, 100, 100);
    let shown = false;
    Object.assign(faded, { checkVisibility: () => shown });
    expect(isCovered(frame, VIEW)).toBe(false);
    shown = true;
    expect(isCovered(frame, VIEW)).toBe(true);
  });

  it("is anything else the document finds on top, even in a corner", () => {
    const zone = document.createElement("div");
    document.body.append(zone);
    let corner: Element | null = null;
    document.elementFromPoint = (x, y) => (x > 450 && y > 350 ? corner : frame);
    // Nothing there (outside the window), the frame itself, or what holds it: not covered.
    for (const top of [null, frame, document.body]) {
      corner = top;
      expect(isCovered(frame, VIEW)).toBe(false);
    }
    corner = zone;
    expect(isCovered(frame, VIEW)).toBe(true);
  });
});

describe("following a view", () => {
  let stop: () => void = () => {};

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    stop();
    vi.useRealTimers();
  });

  /** How often the view is checked in `ms`. */
  function checks(follower: { mock: { calls: unknown[] } }, ms: number): number {
    const before = follower.mock.calls.length;
    vi.advanceTimersByTime(ms);
    return follower.mock.calls.length - before;
  }

  it("checks every frame for as long as the view moves, then only now and then", () => {
    let moving = true;
    const follower = vi.fn(() => moving);
    stop = follow(follower);
    vi.advanceTimersByTime(2000);
    expect(checks(follower, 160)).toBeGreaterThan(5);
    moving = false;
    vi.advanceTimersByTime(1000);
    const idle = checks(follower, 1200);
    expect(idle).toBeGreaterThan(0);
    expect(idle).toBeLessThan(10);
  });

  it("watches while something is dragged, not while the pointer only passes", () => {
    const follower = vi.fn(() => false);
    stop = follow(follower);
    vi.advanceTimersByTime(3000);
    const move = (buttons: number) =>
      window.dispatchEvent(new MouseEvent("pointermove", { buttons }));
    move(0);
    const passing = checks(follower, 160);
    move(1);
    const dragging = checks(follower, 160);
    expect(passing).toBeLessThanOrEqual(1);
    expect(dragging).toBeGreaterThan(5);
  });

  it("stops with the last view", () => {
    const first = vi.fn(() => false);
    const second = vi.fn(() => false);
    const stopFirst = follow(first);
    stop = follow(second);
    stopFirst();
    vi.advanceTimersByTime(50);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalled();
    stop();
    window.dispatchEvent(new Event("resize"));
    expect(checks(second, 2000)).toBe(0);
  });
});
