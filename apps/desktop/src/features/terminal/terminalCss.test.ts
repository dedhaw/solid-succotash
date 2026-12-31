import { afterEach, expect, it } from "vitest";
import css from "./terminal.css?raw";

afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

it("keeps the tabs' hidden labels inside the row that scrolls", () => {
  const sheet = document.createElement("style");
  sheet.textContent = css;
  document.head.append(sheet);
  document.body.innerHTML = `<div class="terminal-tabs"><span class="sr-only">Close zsh</span></div>`;
  // Unpositioned, the row does not clip them and the page grows as wide as all tabs.
  const row = document.querySelector(".terminal-tabs") as HTMLElement;
  expect(getComputedStyle(row).position).toBe("relative");
});
