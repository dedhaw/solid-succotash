import { afterEach, expect, it } from "vitest";
import css from "./overlays.css?raw";

afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

it("wraps a long toast instead of cutting it, above an agent's text bar", () => {
  const sheet = document.createElement("style");
  sheet.textContent = css;
  document.head.append(sheet);
  document.body.innerHTML = `<div class="ov-toasts"><button class="ov-toast-in">Deleted /a/b</button></div>`;
  const style = (selector: string) =>
    getComputedStyle(document.querySelector(selector) as HTMLElement);
  expect(style(".ov-toast-in").whiteSpace).not.toBe("nowrap");
  expect(style(".ov-toast-in").overflowWrap).toBe("anywhere");
  // The text bar with its model button reaches 106px up from the bottom.
  expect(Number.parseInt(style(".ov-toasts").bottom, 10)).toBeGreaterThan(106);
});
