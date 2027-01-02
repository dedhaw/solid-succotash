import { act, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pageReader } from "./trayExclusion";
import { useTrayExclusion } from "./useTrayExclusion";

const tray = vi.hoisted(() => ({ open: true, place: "over" as "over" | "menu" | null }));
vi.mock("../../app/shell/useTray", () => ({ useTray: () => ({ ...tray, toggle: () => {} }) }));

// jsdom lays nothing out: each element's box is what `boxes` says for its id.
type Sides = [left: number, top: number, right: number, bottom: number];
const boxes = new Map<string, Sides>();
let trayHeight = 0;

/** The observers alive now, with what each looks at. */
const observers = new Set<{ changed: () => void; on: Set<Element> }>();
class FakeResizeObserver {
  private readonly entry: { changed: () => void; on: Set<Element> };
  constructor(changed: () => void) {
    this.entry = { changed, on: new Set() };
    observers.add(this.entry);
  }
  observe(element: Element) {
    this.entry.on.add(element);
  }
  disconnect() {
    observers.delete(this.entry);
  }
}
const resized = (id: string) =>
  act(() => {
    for (const { changed, on } of [...observers]) {
      if ([...on].some((element) => element.id === id)) changed();
    }
  });

function Pane({ rows }: { rows: string[] }) {
  const scroller = useRef<HTMLDivElement>(null);
  useTrayExclusion(scroller);
  return (
    <div id="scroller" ref={scroller}>
      <div id="chat" className="ag-chat" style={{ paddingLeft: 24, paddingRight: 24 }}>
        {rows.map((id) => (
          <div key={id} id={id}>
            text
          </div>
        ))}
      </div>
    </div>
  );
}

const byId = (id: string) => document.getElementById(id) as HTMLElement;
const free = () => [...document.querySelectorAll("[data-tray-free]")].map((node) => node.id);
const wrapped = () => [...document.querySelectorAll("[data-tray-wrap]")].map((node) => node.id);
const clear = () => byId("scroller").style.getPropertyValue("--ag-tray-clear");
const ROWS = ["r1", "r2", "r3", "r4"];

/** Puts the rows one under the other, 100 tall each, the first at `top`. */
const layRows = (top: number, ids = ROWS) =>
  ids.forEach((id, index) => {
    boxes.set(id, [304, top + index * 100, 1256, top + (index + 1) * 100]);
  });

beforeEach(() => {
  tray.open = true;
  tray.place = "over";
  observers.clear();
  boxes.clear();
  // A lone agent pane 1000 wide; the tray over its top right ends at 48 + 200.
  boxes.set("scroller", [280, 0, 1280, 800]);
  boxes.set("chat", [280, 0, 1280, 2000]);
  boxes.set("tray", [1016, 48, 1264, 700]);
  trayHeight = 200;
  layRows(20);
  document.body.insertAdjacentHTML(
    "beforeend",
    '<aside id="tray"><div id="card" class="env-tray"></div></aside>',
  );
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const [left, top, right, bottom] = boxes.get(this.id) ?? [0, 0, 0, 0];
    return { left, top, right, bottom, width: right - left, height: bottom - top } as DOMRect;
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.id === "card" ? trayHeight : 0;
  });
});

afterEach(() => {
  byId("tray").remove();
  vi.unstubAllGlobals();
});

describe("the transcript beside the Environment tray", () => {
  it("keeps the rows level with the tray clear of it, and frees the first one under it", () => {
    render(<Pane rows={ROWS} />);
    // The tray ends at 248, and 12 more count as level: r3 starts at 220, r4 at 320.
    expect(wrapped()).toEqual(["chat"]);
    expect(free()).toEqual(["r4"]);
    // The text ends 24 left of the tray: 1280 - 24 (padding) - 1016 + 24.
    expect(clear()).toBe("264px");
  });

  it("follows the scroll", () => {
    render(<Pane rows={ROWS} />);
    layRows(-130);
    act(() => void byId("scroller").dispatchEvent(new Event("scroll")));
    // Now r4 starts at 170, level with the tray like all the others.
    expect(free()).toEqual([]);
    layRows(200);
    act(() => void byId("scroller").dispatchEvent(new Event("scroll")));
    expect(free()).toEqual(["r2"]);
  });

  it("keeps the rows under the tray where they are when one above them is wrapped again", () => {
    const rows = [...ROWS, "r5"];
    render(<Pane rows={rows} />);
    expect(free()).toEqual(["r4"]);
    // Scrolled down by 100: r4 starts at 220, level with the tray, and r5 at 320.
    layRows(-80, rows);
    // Stepping aside makes r4 30 taller, which pushes r5 down.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const [left, top, right, bottom] = boxes.get(this.id) ?? [0, 0, 0, 0];
      const pushed = this.id === "r5" && !byId("r4").hasAttribute("data-tray-free") ? 30 : 0;
      return { left, right, top: top + pushed, bottom: bottom + pushed } as DOMRect;
    });
    byId("scroller").scrollTop = 100;
    act(() => void byId("scroller").dispatchEvent(new Event("scroll")));
    expect(free()).toEqual(["r5"]);
    // The scroll takes up the 30 pixels, so r5 is drawn where it was.
    expect(byId("scroller").scrollTop).toBe(130);
  });

  it("moves the rows aside in one short move for the tray, and at once while scrolling", () => {
    vi.useFakeTimers();
    try {
      render(<Pane rows={ROWS} />);
      const moving = () => byId("scroller").hasAttribute("data-tray-moving");
      expect(moving()).toBe(true);
      act(() => void vi.advanceTimersByTime(300));
      expect(moving()).toBe(false);
      layRows(-130);
      act(() => void byId("scroller").dispatchEvent(new Event("scroll")));
      expect(free()).toEqual([]);
      expect(moving()).toBe(false);
      trayHeight = 60;
      resized("card");
      expect(moving()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("follows the tray's size, the pane's and the window's", () => {
    render(<Pane rows={ROWS} />);
    trayHeight = 60;
    resized("card");
    expect(free()).toEqual(["r2"]);
    // A pane that now ends left of the tray has nothing to keep clear of.
    boxes.set("scroller", [280, 0, 1000, 800]);
    boxes.set("chat", [280, 0, 1000, 2000]);
    resized("scroller");
    expect([wrapped(), free(), clear()]).toEqual([[], [], ""]);
    boxes.set("scroller", [280, 0, 1280, 800]);
    boxes.set("chat", [280, 0, 1280, 2000]);
    act(() => void window.dispatchEvent(new Event("resize")));
    expect([wrapped(), free(), clear()]).toEqual([["chat"], ["r2"], "264px"]);
  });

  it("marks the rows again when others are drawn in their place", () => {
    const { rerender } = render(<Pane rows={ROWS} />);
    const next = ["n1", "n2", "n3", "n4", "n5"];
    layRows(20, next);
    rerender(<Pane rows={next} />);
    expect(free()).toEqual(["n4"]);
  });

  it("keeps the marks of a tab that goes behind another", () => {
    render(<Pane rows={ROWS} />);
    boxes.set("scroller", [0, 0, 0, 0]);
    resized("scroller");
    expect([wrapped(), free(), clear()]).toEqual([["chat"], ["r4"], "264px"]);
  });

  it("takes every mark off, and stops looking, when the tray is pushed away", () => {
    const { rerender } = render(<Pane rows={ROWS} />);
    tray.open = false;
    rerender(<Pane rows={ROWS} />);
    expect([wrapped(), free(), clear()]).toEqual([[], [], ""]);
    expect(observers.size).toBe(0);
    act(() => {
      byId("scroller").dispatchEvent(new Event("scroll"));
      window.dispatchEvent(new Event("resize"));
    });
    expect(wrapped()).toEqual([]);
  });

  it("does not step aside for a tray that is a menu, or has nothing in it", () => {
    tray.place = "menu";
    const { unmount } = render(<Pane rows={ROWS} />);
    expect(wrapped()).toEqual([]);
    unmount();
    tray.place = "over";
    trayHeight = 0;
    render(<Pane rows={ROWS} />);
    expect([wrapped(), clear()]).toEqual([[], ""]);
  });

  it("works where sizes cannot be watched", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    render(<Pane rows={ROWS} />);
    expect(free()).toEqual(["r4"]);
  });
});

describe("pageReader", () => {
  it("knows a block that is not drawn from one at the top of the screen", () => {
    const read = pageReader();
    const block = document.createElement("div");
    block.id = "block";
    expect(read.box(block)).toBeNull();
    boxes.set("block", [0, 0, 100, 40]);
    expect(read.box(block)).toEqual({ top: 0, bottom: 40 });
    // An empty block has a place of its own.
    boxes.set("block", [0, 90, 0, 90]);
    expect(read.box(block)).toEqual({ top: 90, bottom: 90 });
  });

  it("looks into a block again only when it has other children", () => {
    const read = pageReader();
    const block = document.createElement("div");
    document.body.append(block);
    block.innerHTML = "<p>one</p>";
    expect(read.splits(block)).toBe(true);
    const looked = vi.spyOn(window, "getComputedStyle");
    expect(read.splits(block)).toBe(true);
    expect(looked).not.toHaveBeenCalled();
    block.append(document.createElement("span"));
    expect(read.splits(block)).toBe(false);
    block.remove();
  });
});
