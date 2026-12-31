import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TOUCH_QUERY } from "../../lib/touch";
import { coveredHeight, followKeyboard } from "./keyboard";

class FakeViewport extends EventTarget {
  height = 874;
  scale = 1;
  offsetTop = 0;
  become(change: Partial<Pick<FakeViewport, "height" | "scale" | "offsetTop">>) {
    Object.assign(this, change);
    this.dispatchEvent(new Event("resize"));
  }
}

const root = document.documentElement;
let view: FakeViewport;
let stop = () => {};

function start(touch: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: touch && query === TOUCH_QUERY }));
  stop = followKeyboard();
}

beforeEach(() => {
  view = new FakeViewport();
  vi.stubGlobal("visualViewport", view);
  // As iOS reports it: only the document keeps the height of the page.
  vi.stubGlobal("innerHeight", 488);
  vi.spyOn(root, "clientHeight", "get").mockReturnValue(874);
  vi.stubGlobal("scrollTo", vi.fn());
  // jsdom has no layout, and so no scrollIntoView.
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  stop();
  vi.unstubAllGlobals();
});

describe("followKeyboard", () => {
  it("ends the layout above the keyboard, and gives the room back", () => {
    start(true);
    view.become({ height: 488 });
    expect(root.style.getPropertyValue("--keyboard-h")).toBe("386px");
    expect(root).toHaveAttribute("data-keyboard");

    view.become({ height: 874 });
    expect(root.style.getPropertyValue("--keyboard-h")).toBe("0px");
    expect(root).not.toHaveAttribute("data-keyboard");
  });

  it("undoes the pan that takes the top bar off the screen", () => {
    start(true);
    view.become({ height: 488, offsetTop: 200 });
    expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
  });

  it("does nothing where the keyboard is a real one", () => {
    start(false);
    view.become({ height: 488 });
    expect(root).not.toHaveAttribute("data-keyboard");
  });
});

it("takes neither a zoom nor a browser toolbar for a keyboard", () => {
  expect(coveredHeight(874, { height: 437, scale: 2 })).toBe(0);
  expect(coveredHeight(874, { height: 820, scale: 1 })).toBe(0);
  expect(coveredHeight(874, { height: 488, scale: 1 })).toBe(386);
});
