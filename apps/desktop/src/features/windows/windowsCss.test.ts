import { afterEach, expect, it } from "vitest";
import shell from "../../app/shell.css?raw";
import windows from "./windows.css?raw";

afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

it("keeps the close button in the widget's header and the scrolling in its panel", () => {
  const sheet = document.createElement("style");
  // The last rules are app/mobile.css's for touch targets, which a widget is narrow enough for.
  sheet.textContent = `${shell}\n${windows}\n.icon-button { width: 44px; height: 44px; } button { min-height: 44px; }`;
  document.head.append(sheet);
  document.body.innerHTML = `<header class="widget-chrome"><button class="icon-button widget-chrome-close"></button></header><div class="single widget"></div>`;
  const style = (selector: string) =>
    getComputedStyle(document.querySelector(selector) as HTMLElement);
  expect(style(".widget-chrome-close").height).toBe("20px");
  expect(Number.parseInt(style(".widget-chrome-close").minHeight, 10)).toBe(0);
  expect(style(".single").position).toBe("relative");
});
