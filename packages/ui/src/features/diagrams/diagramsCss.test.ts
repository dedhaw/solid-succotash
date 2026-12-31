import { afterEach, expect, it } from "vitest";
import css from "./diagrams.css?raw";

afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

it("lets the drawing tools shrink only in a narrow pane's bar", () => {
  const sheet = document.createElement("style");
  sheet.textContent = css;
  document.head.append(sheet);
  document.body.innerHTML = `<div class="dg-canvas"><div class="excalidraw">
    <div class="App-menu_top"><div class="App-toolbar-container" id="wide"></div></div>
    <div class="App-top-bar"><div class="App-toolbar-container" id="narrow"></div></div>
  </div></div>`;
  const least = (id: string) =>
    getComputedStyle(document.getElementById(id) as HTMLElement).minWidth;
  // Free to shrink in the wide pane's grid, its box was narrower than its tools.
  expect(least("wide")).not.toBe("0px");
  expect(least("narrow")).toBe("0px");
});
