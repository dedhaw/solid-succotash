import { afterEach, expect, it } from "vitest";
import css from "./accounts.css?raw";

afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

it("keeps room for an agent's name beside its buttons, which wrap below it", () => {
  const sheet = document.createElement("style");
  sheet.textContent = css;
  document.head.append(sheet);
  document.body.innerHTML = `<div class="accounts-row"><div class="accounts-row-main"></div></div>`;
  const style = (selector: string) =>
    getComputedStyle(document.querySelector(selector) as HTMLElement);
  expect(style(".accounts-row").flexWrap).toBe("wrap");
  expect(Number.parseInt(style(".accounts-row-main").flexBasis, 10)).toBeGreaterThanOrEqual(160);
});
