import { afterEach, expect, it } from "vitest";
import css from "./agent.css?raw";

afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

it("leaves room under an answer for its Copy button, so the next row is not over it", () => {
  const sheet = document.createElement("style");
  sheet.textContent = css;
  document.head.append(sheet);
  document.body.innerHTML = `<div class="ag-chat">
    <div class="ag-msg ag-say"><p>Hi</p><div class="ag-say-actions"><button class="ag-copy"></button></div></div>
    <div class="ag-msg ag-result">Done</div></div>`;
  const px = (selector: string, property: "height" | "marginTop") =>
    Number.parseInt(
      getComputedStyle(document.querySelector(selector) as HTMLElement)[property],
      10,
    );
  expect(px(".ag-copy", "height")).toBeGreaterThan(0);
  expect(px(".ag-result", "marginTop")).toBeGreaterThanOrEqual(px(".ag-copy", "height"));
});
