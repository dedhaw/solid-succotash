import { expect, it, vi } from "vitest";
import { keepInPane } from "./withinPane";

const box = (left: number, right: number) => ({ left, right }) as DOMRect;

/** A menu from `at` to `at + width` that its styles place against a button that starts at 500. */
function place(at: number, width: number, [left, right]: [number, number]) {
  const pane = document.createElement("div");
  const anchor = document.createElement("div");
  const menu = document.createElement("div");
  pane.style.overflowX = "hidden";
  pane.append(anchor);
  anchor.append(menu);
  document.body.append(pane);
  vi.spyOn(pane, "getBoundingClientRect").mockReturnValue(box(left, right));
  vi.spyOn(anchor, "getBoundingClientRect").mockReturnValue(box(500, 560));
  vi.spyOn(menu, "offsetLeft", "get").mockReturnValue(at - 500);
  vi.spyOn(menu, "offsetWidth", "get").mockImplementation(
    () => Number.parseFloat(menu.style.width) || width,
  );
  keepInPane(anchor, menu);
  return menu.style;
}

it("leaves a menu that opens to the left where it is, if it fits there", () => {
  // From 360 to 560. Counted from the button it would reach 700, outside the pane.
  const style = place(360, 200, [300, 600]);
  expect([style.left, style.right, style.width]).toEqual(["", "", ""]);
});

it("moves a menu that opens to the left out of the left edge", () => {
  // The pane starts at 400: the menu at 408, 92 to the left of the button.
  const style = place(360, 200, [400, 700]);
  expect([style.left, style.right, style.width]).toEqual(["-92px", "auto", ""]);
});

it("fits a menu wider than the pane between its edges", () => {
  const style = place(360, 200, [440, 584]);
  expect([style.left, style.width, style.minWidth]).toEqual(["-52px", "128px", "0px"]);
});
