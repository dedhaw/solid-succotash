import { describe, expect, it } from "vitest";
import {
  type Box,
  exclusion,
  firstBelow,
  GAP_X,
  GAP_Y,
  MIN_TEXT,
  mark,
  NO_MARKS,
  plan,
  type Reader,
  splits,
} from "./trayExclusion";

const box = (left: number, top: number, right: number, bottom: number): Box => ({
  left,
  top,
  right,
  bottom,
});

// A lone agent pane, 1000 wide, with 24px of padding; the tray is 248 wide,
// 16 from the window's edge and 300 tall.
const scroller = box(280, 0, 1280, 800);
const content = box(304, 22, 1256, 4000);
const tray = box(1016, 48, 1264, 348);

describe("exclusion", () => {
  it("ends the rows level with the tray a gap to its left", () => {
    const found = exclusion(tray, scroller, content);
    // The text's right edge (1256 - clear) is GAP_X left of the tray (1016).
    expect(found).toEqual({ edge: 348 + GAP_Y, clear: 1256 - 1016 + GAP_X });
    expect(1256 - (found?.clear ?? 0)).toBe(1016 - GAP_X);
  });

  it("follows the tray's height, and does not depend on how far the transcript is scrolled", () => {
    const taller = exclusion({ ...tray, bottom: 620 }, scroller, content);
    expect(taller?.edge).toBe(620 + GAP_Y);
    // Scrolled: the content's box moves up, the tray and the scroller stay.
    const scrolled = exclusion(tray, scroller, { ...content, top: -2000, bottom: 2000 });
    expect(scrolled).toEqual(exclusion(tray, scroller, content));
  });

  it("is nothing without a tray on screen", () => {
    expect(exclusion(null, scroller, content)).toBeNull();
    // Hidden by the narrow layout: no height.
    expect(exclusion({ ...tray, bottom: tray.top }, scroller, content)).toBeNull();
  });

  it("is nothing when the tray is beside the transcript, or above or under it", () => {
    // A pane that ends where the tray starts.
    const beside = box(280, 0, 1000, 800);
    expect(exclusion(tray, beside, box(304, 22, 976, 4000))).toBeNull();
    expect(exclusion(tray, box(280, 400, 1280, 800), content)).toBeNull();
    expect(exclusion(tray, box(280, -300, 1280, 40), content)).toBeNull();
  });

  it("is nothing for a transcript that is not laid out", () => {
    expect(exclusion(tray, box(0, 0, 0, 0), box(0, 0, 0, 0))).toBeNull();
  });

  it("never squeezes the text under its least width", () => {
    // A 400px pane wholly under the tray's side of the window.
    const narrow = box(880, 0, 1280, 800);
    const inner = box(904, 22, 1256, 4000);
    const found = exclusion(tray, narrow, inner);
    expect(found?.clear).toBe(1256 - 904 - MIN_TEXT);
    // No room to give at all.
    expect(exclusion(tray, narrow, box(1100, 22, 1256, 4000))).toBeNull();
  });
});

describe("firstBelow", () => {
  const tops = [0, 40, 80, 300, 360, 500];
  const find = (edge: number, list: (number | null)[] = tops) =>
    firstBelow(list.length, (index) => list[index] ?? null, edge);

  it("finds the first block that starts at or under the edge", () => {
    expect(find(300)).toBe(3);
    expect(find(301)).toBe(4);
    expect(find(360)).toBe(4);
    expect(find(361)).toBe(5);
  });

  it("answers the count when every block is above, and 0 when none is", () => {
    expect(find(10_000)).toBe(tops.length);
    expect(find(0)).toBe(0);
    expect(find(100, [])).toBe(0);
  });

  it("skips blocks that are not drawn", () => {
    expect(find(360, [0, null, 80, null, null, 360, 500])).toBe(5);
    expect(find(360, [null, null, 400])).toBe(2);
    expect(find(360, [0, 100, null, null])).toBe(4);
    expect(find(360, [null, null])).toBe(2);
  });

  it("looks at few blocks of a long transcript", () => {
    let asked = 0;
    const index = firstBelow(
      10_000,
      (at) => {
        asked += 1;
        return at * 30;
      },
      30 * 7000 + 1,
    );
    expect(index).toBe(7001);
    expect(asked).toBeLessThan(20);
  });
});

/** A transcript of stacked blocks, each given as [id, height, children?]. */
type Spec = [id: string, height: number, children?: Spec[]];

function build(specs: Spec[], solid: string[] = []) {
  const boxes = new Map<Element, { top: number; bottom: number }>();
  const root = document.createElement("div");
  const fill = (parent: Element, list: Spec[], from: number) => {
    let top = from;
    for (const [id, height, children] of list) {
      const element = document.createElement("div");
      element.id = id;
      parent.append(element);
      boxes.set(element, { top, bottom: top + height });
      if (children) fill(element, children, top);
      top += height;
    }
  };
  fill(root, specs, 0);
  const read: Reader = {
    box: (element) => boxes.get(element) ?? null,
    splits: (element) => element.childElementCount > 0 && !solid.includes(element.id),
  };
  const idsOf = (list: Element[]) => list.map((element) => element.id || "root");
  return { root, read, idsOf };
}

describe("plan", () => {
  it("frees the first row under the edge: the rows before it keep clear", () => {
    const { root, read, idsOf } = build([
      ["a", 100],
      ["b", 100],
      ["c", 100],
      ["d", 100],
    ]);
    const marks = plan(root, 200, read);
    expect(idsOf(marks.wrap)).toEqual(["root"]);
    expect(idsOf(marks.free)).toEqual(["c"]);
  });

  it("frees nothing while every row is level with the tray", () => {
    const { root, read, idsOf } = build([
      ["a", 100],
      ["b", 100],
    ]);
    const marks = plan(root, 500, read);
    expect(idsOf(marks.wrap)).toEqual(["root"]);
    expect(marks.free).toEqual([]);
  });

  it("looks inside a long message that the edge cuts", () => {
    const { root, read, idsOf } = build([
      ["user", 40],
      [
        "say",
        900,
        [
          ["p1", 200],
          ["p2", 200],
          ["p3", 500],
        ],
      ],
      ["done", 26],
    ]);
    // The edge is inside p2: p1 and p2 keep clear, p3 and the rows after run wide.
    const marks = plan(root, 300, read);
    expect(idsOf(marks.wrap)).toEqual(["root", "say"]);
    expect(idsOf(marks.free)).toEqual(["done", "p3"]);
  });

  it("goes on into a list, item by item", () => {
    const { root, read, idsOf } = build([
      [
        "say",
        600,
        [
          ["p", 100],
          [
            "list",
            500,
            [
              ["li1", 100],
              ["li2", 100],
              ["li3", 300],
            ],
          ],
        ],
      ],
    ]);
    const marks = plan(root, 250, read);
    expect(idsOf(marks.wrap)).toEqual(["root", "say", "list"]);
    expect(idsOf(marks.free)).toEqual(["li3"]);
  });

  it("keeps a block whole when it cannot be taken apart", () => {
    const { root, read, idsOf } = build(
      [
        ["card", 400, [["inner", 400]]],
        ["after", 40],
      ],
      ["card"],
    );
    const marks = plan(root, 200, read);
    expect(idsOf(marks.wrap)).toEqual(["root"]);
    expect(idsOf(marks.free)).toEqual(["after"]);
  });

  it("does not look inside a row that ends above the edge", () => {
    const { root, read, idsOf } = build([
      ["say", 200, [["p1", 200]]],
      ["next", 100],
    ]);
    expect(idsOf(plan(root, 200, read).wrap)).toEqual(["root"]);
  });
});

describe("splits", () => {
  const make = (html: string) => {
    const host = document.createElement("div");
    host.innerHTML = html;
    document.body.append(host);
    return host.firstElementChild as Element;
  };

  it("takes a stack of blocks apart", () => {
    expect(splits(make("<div><p>one</p><pre>two</pre><ul><li>three</li></ul></div>"))).toBe(true);
  });

  it("keeps text, inline content and boxed blocks whole", () => {
    expect(splits(make("<p>plain</p>"))).toBe(false);
    expect(splits(make("<p>with <code>code</code></p>"))).toBe(false);
    expect(splits(make("<li>text<ul><li>nested</li></ul></li>"))).toBe(false);
    expect(splits(make('<div style="display:flex"><p>a</p></div>'))).toBe(false);
    expect(splits(make('<div style="border:1px solid red"><p>a</p></div>'))).toBe(false);
    expect(splits(make('<div style="background-color:#222"><p>a</p></div>'))).toBe(false);
    expect(splits(make('<div style="overflow:hidden"><p>a</p></div>'))).toBe(false);
    expect(splits(make("<div data-tray-whole><p>a</p></div>"))).toBe(false);
  });
});

describe("mark", () => {
  it("writes only what differs and takes old marks off", () => {
    const { root, read } = build([
      ["a", 100],
      ["b", 100],
      ["c", 100],
    ]);
    const [a, b, c] = Array.from(root.children) as [Element, Element, Element];
    let marks = mark(NO_MARKS, plan(root, 100, read));
    expect(root.hasAttribute("data-tray-wrap")).toBe(true);
    expect(b.hasAttribute("data-tray-free")).toBe(true);

    marks = mark(marks, plan(root, 200, read));
    expect(b.hasAttribute("data-tray-free")).toBe(false);
    expect(c.hasAttribute("data-tray-free")).toBe(true);
    expect(a.attributes.length).toBe(1); // its id only

    mark(marks, NO_MARKS);
    expect(root.hasAttribute("data-tray-wrap")).toBe(false);
    expect(c.hasAttribute("data-tray-free")).toBe(false);
  });
});
